// node i18n.mjs ui-check <code> --url http://127.0.0.1:9091 --user admin --pass … [--cookie n=v] [--out ui-<code>.tsv] [--chrome path]
// Opens DABcast in the given language in a headless Chromium (DevTools protocol, no npm package), opens the
// windows and tabs of the interface, and lists every text shown that is neither a translation of the
// dictionary nor kept in English on purpose: the texts built at run time that `todo` cannot find.
// Texts are read in English, then given to the engine of the language (dictionary + patterns) in the page.
// Read-only: it only clicks buttons that open windows (never Start / Stop / Save). Use a TEST instance anyway.
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs in the page: same SKIP selector as web/i18n.js (user content), then opens the windows one by one.
const PAGE_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SKIP = 'script, style, pre, textarea, code, [translate="no"], .ps, .dls-text, .stream-title, .spi-ps, .sl-name, .sl-dls, .pl-name, .pl-dls, .pl-meta, .lv-name, .svc-actbar-name, .meta-live-dls, .sys-ver, [data-pl], .pending-head b, #logoManageServiceName';
  const out = new Map();
  const where = (n) => n.closest('dialog')?.id || 'page';
  const grab = () => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n; while ((n = w.nextNode())) {
      if (n.nodeType === 3) {
        const t = n.nodeValue.trim().replace(/[ \\t]+/g, ' ');
        if (/[A-Za-z]{2}/.test(t) && !n.parentElement.closest(SKIP) && !out.has(t)) out.set(t, where(n.parentElement));
      } else for (const a of ['title', 'placeholder', 'aria-label', 'data-detail']) {
        const v = n.getAttribute(a);
        if (v && /[A-Za-z]{2}/.test(v) && !n.closest(SKIP) && !out.has(v)) out.set(v, where(n) + ' @' + a);
      }
    }
  };
  const closeAll = () => document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  grab();
  const buttons = ['#muxSummary', '#btnLogs', '#btnSpi', '#btnLevels', '#btnPlayer', '#btnAbout', '#btnAdvDiag', '#btnSlides', '#btnAuth', '#btnTelegram', '#btnLegal', '#btnCheckUpdate'];
  for (const sel of buttons) {
    const b = document.querySelector(sel);
    if (!b) continue;
    b.click(); await sleep(1500); grab();
    for (const t of document.querySelectorAll('dialog[open] [data-tab]')) { t.click(); await sleep(400); grab(); }
    if (sel !== '#btnAbout') closeAll();   // Advanced diagnostics opens from Sys. info
    await sleep(200);
  }
  closeAll();
  const row = document.querySelector('#svcTable tbody tr, table tbody tr');
  row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); await sleep(1500);
  for (const t of document.querySelectorAll('#dlgService [data-tab]')) { t.click(); await sleep(400); grab(); }
  closeAll();
  return [...out];
})()`;

function findChrome(given) {
  const list = [given, process.env.CHROME, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/snap/bin/chromium'];
  return list.find((p) => p && existsSync(p));
}

export async function uiCheck({ code, url, user, pass, out, readLang }) {
  const opt = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  if (!opt('cookie') && (!user || !pass)) throw new Error('--user and --pass are needed (an account of the DABcast instance), or --cookie name=value');
  const L = readLang(code);
  if (!L) throw new Error(`no web/i18n-${code}.js: run 'apply' first`);
  const chrome = findChrome(opt('chrome'));
  if (!chrome) throw new Error('Chromium / Chrome not found: give its path with --chrome');

  let cookie = opt('cookie');
  if (!cookie) {
    const login = await fetch(new URL('/api/auth/login', url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) });
    if (!login.ok) throw new Error(`login refused: HTTP ${login.status}`);
    cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  }
  if (!cookie.includes('=')) throw new Error('no session cookie in the login answer');

  const profile = mkdtempSync(path.join(tmpdir(), 'dabcast-i18n-'));
  const port = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  try {
    let wsUrl;
    for (let i = 0; i < 50 && !wsUrl; i++) {
      try { wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl; } catch { /* not up yet */ }
      if (!wsUrl) await sleep(200);
    }
    if (!wsUrl) throw new Error('Chromium did not start');
    const sock = new WebSocket(wsUrl);
    await new Promise((r, j) => { sock.addEventListener('open', r); sock.addEventListener('error', j); });
    let id = 0; const pend = new Map();
    sock.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
    const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); sock.send(JSON.stringify({ id: i, method, params })); });
    await cdp('Page.enable'); await cdp('Network.enable');
    const [name, ...rest] = cookie.split('=');
    await cdp('Network.setCookie', { name, value: rest.join('='), domain: new URL(url).hostname, path: '/' });
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    // 1. the interface in English: every text shown
    await cdp('Page.navigate', { url: `${new URL('/', url)}?lang=en` });
    await sleep(5000);
    const r = await cdp('Runtime.evaluate', { expression: PAGE_SCRIPT, returnByValue: true, awaitPromise: true, timeout: 120000 });
    const shown = r.result?.result?.value;
    if (!Array.isArray(shown)) throw new Error(`page script failed: ${JSON.stringify(r.result?.exceptionDetails?.exception?.description || r)}`);
    // 2. the same texts through the engine of the language (dictionary + patterns), in the page
    await cdp('Page.navigate', { url: `${new URL('/', url)}?lang=${code}` });
    await sleep(3000);
    const t = await cdp('Runtime.evaluate', { expression: `(${JSON.stringify(shown.map(([x]) => x))}).map((s) => DABCAST_I18N.t(s))`, returnByValue: true });
    const done = t.result?.result?.value;
    if (!Array.isArray(done)) throw new Error('the language did not load in the page (web/i18n-' + code + '.js, LANGS of web/i18n.js)');
    await cdp('Runtime.evaluate', { expression: "localStorage.removeItem('dabcast.lang')" });
    sock.close();

    const same = new Set(L.same);
    const left = shown.filter(([x], i) => done[i] === x && !same.has(x)
      && !/^[\d\s.,:/%+\-–—()×·|kKMGTbBpsHzdBFSUILC#]+$/.test(x) && !/^\d{1,2}:\d{2}(:\d{2})?\s?[AP]M$/.test(x));
    const lines = [`# ${code}: texts still shown in English (ui-check, ${new Date().toISOString().slice(0, 16)}). Some are values / names: keep them with '='.`,
      ...left.map(([t, w]) => `${t.replace(/\s+/g, ' ')}\t\t${w}`)];
    writeFileSync(out, `${lines.join('\n')}\n`);
    console.log(`${shown.length} texts seen, ${left.length} not translated → ${out}`);
  } finally {
    proc.kill();
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
  }
}
