// DABcast — interface language. Display only: the English text written by index.html / app.js / login.js
// is the key of web/i18n-<code>.js; a text with no translation stays in English.
// Language: ?lang=<code> (kept in localStorage 'dabcast.lang'), else the first browser language in LANGS.
// Never translated: user content (station names, DLS, stream titles…), ODR tools' output. The log file is in English:
// the lines written by DABcast are translated when shown (log(), section 'log' of the language file).
// New language: tools/i18n/README.md (dictionary web/i18n-<code>.js + one line in LANGS).
(() => {
  // Languages offered (code → own name). 'en' = the interface as written, no dictionary.
  const LANGS = { en: 'English', fr: 'Français', de: 'Deutsch', es: 'Español', nl: 'Nederlands', it: 'Italiano' };
  const q = new URLSearchParams(location.search).get('lang');
  if (LANGS[q]) localStorage.setItem('dabcast.lang', q);
  const saved = localStorage.getItem('dabcast.lang');
  const browser = (navigator.languages?.length ? navigator.languages : [navigator.language || ''])
    .map((l) => String(l).slice(0, 2).toLowerCase()).find((c) => LANGS[c]);
  const lang = LANGS[saved] ? saved : (browser || 'en');

  // Settings dialog: language selector, built from LANGS (works in every language)
  const bindSelect = () => {
    const sel = document.getElementById('s_lang');
    if (!sel) return;
    sel.innerHTML = '';
    for (const [code, name] of Object.entries(LANGS)) sel.add(new Option(name, code));
    sel.value = lang;
    sel.addEventListener('change', () => { localStorage.setItem('dabcast.lang', sel.value); location.reload(); });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindSelect); else bindSelect();

  window.DABCAST_I18N = { lang, langs: LANGS, start: () => {}, t: (s) => s, log: (s) => s };
  if (lang === 'en') return;
  document.documentElement.lang = lang;

  // Elements holding user content or raw server text: left as they are
  const SKIP = 'script, style, pre, textarea, code, [translate="no"], .ps, .dls-text, .stream-title, .spi-ps, .sl-name, .sl-dls, '
    + '.pl-name, .pl-dls, .pl-meta, .lv-name > span:first-child, .svc-actbar-name, .meta-live-dls, .sys-ver, [data-pl], .pending-head b, #logoManageServiceName';
  const ATTRS = ['title', 'placeholder', 'aria-label', 'data-detail', 'data-l'];

  // Called by the dictionary file: start(dictionary, { same: [...], patterns: (tr, dict) => [[regexp, replacement], …] })
  window.DABCAST_I18N.start = (FR, opts = {}) => {
    // Patterns: '{0} s ago' → /^(.*?) s ago$/, tried only when the text holds its longest fixed part
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const compile = (dict) => {
    const TPL = [];
    for (const [en, fr] of Object.entries(dict)) {
      if (!/\{\d+\}/.test(en)) continue;
      const parts = en.split(/(\{\d+\})/);
      const order = [];
      const re = new RegExp('^' + parts.map((p) => { const m = /^\{(\d+)\}$/.exec(p); if (!m) return esc(p); order.push(m[1]); return '([\\s\\S]*?)'; }).join('') + '$');
      const anchor = parts.filter((p, i) => i % 2 === 0).sort((a, b) => b.length - a.length)[0];
      if (!/[A-Za-z]{2}/.test(anchor)) continue;   // a pattern with no word of its own would match anything
      TPL.push({ re, anchor, order, fr, glued: /\}\{/.test(en) });   // '{1}{2}': split point ambiguous
    }
    return TPL.sort((a, b) => b.anchor.length - a.anchor.length || b.order.length - a.order.length);
    };
    const TPL = compile(FR);
    const tpl = (s, list = TPL, tr = trText) => {
      for (const t of list) {
        if (!s.includes(t.anchor)) continue;
        const m = t.re.exec(s);
        if (!m) continue;
        if (t.glued && m.slice(1).some((x) => x.includes(' · '))) continue;   // '{1}{2}' cut a list in the wrong place
        const v = {};
        t.order.forEach((n, i) => { if (v[n] === undefined) v[n] = m[i + 1]; });
        // a value that is itself a known text (e.g. a status word) is translated too
        return t.fr.replace(/\{(\d+)\}/g, (x, n) => { const val = v[n] ?? ''; const k = val.trim(); if (!k || !/[A-Za-z]{2}/.test(k)) return val; const f = tr(k); return f !== k ? val.replace(k, f) : val; });
      }
      return undefined;
    };
    const memo = new Map();
    const tr0 = (s) => {
      if (FR[s] !== undefined) return FR[s];
      const r = tpl(s);
      if (r !== undefined) return r;
      for (const [re, rep] of RX) if (re.test(s)) { const r = s.replace(re, rep); if (r !== s) return r; }
      const sym = /^([⚠✓✗✔✘❌⏳↻•]\uFE0F?\s*)([\s\S]*[A-Za-z][\s\S]*)$/.exec(s);   // '⚠ message', '✓ message'
      if (sym) { const f = tr(sym[2]); if (f !== sym[2]) return sym[1] + f; }
      const tail = /^([\s\S]*[A-Za-z][\s\S]*?)(\s*[▲▼✓⚠·]+)$/.exec(s);   // 'UNSTABLE ▲', 'text ·'
      if (tail) { const f = tr(tail[1]); if (f !== tail[1]) return f + tail[2]; }
      if (s.includes(' · ')) { const f = s.split(' · ').map(tr).join(' · '); if (f !== s) return f; }   // 'value · sub' pieces, each a known text
      if (/[.!] [A-Z]/.test(s)) {   // several server errors joined by a space: sentence by sentence
        const p = s.split(/(?<=[.!]) (?=[A-Z])/);
        const f = p.map(tr);
        if (f.some((x, i) => x !== p[i])) return f.join(' ');
      }
      return s;
    };
    const trText = (s) => {
      let r = memo.get(s);
      if (r === undefined) { if (memo.size > 20000) memo.clear(); r = tr0(s); memo.set(s, r); }
      return r;
    };
    const tr = trText;
    // Hand-written patterns of the language file (texts built from several pieces), given tr() and the dictionary
    const RX = typeof opts.patterns === 'function' ? opts.patterns(tr, FR) : [];
    // Text on several lines whose lines are all in the dictionary: before anything else (joined in one, a pattern
    // such as '{0} = nothing is sent' took the first sentence as a value and left it in English)
    const byLines = (t) => {
      if (!t.includes('\n') || FR[t] !== undefined || FR[t.replace(/\s+/g, ' ')] !== undefined) return null;
      const l = t.split('\n').map((x) => x.trim());
      return l.every((x) => !x || FR[x] !== undefined) ? l.map((x) => (x ? FR[x] : x)).join('\n') : null;
    };
    // Multi-line messages (confirm / alert / titles): line by line when the whole text is not known
    const trMsg = (s) => {
      if (typeof s !== 'string') return s;
      const t = s.trim(); const f = byLines(t) ?? tr(t);
      if (f !== t) return s.replace(t, f);
      if (!s.includes('\n')) return s;
      const one = t.replace(/\s+/g, ' ');   // question on several lines: one text in the dictionary
      const g = tr(one);
      if (g !== one) return g;
      return s.split('\n').map((l) => { const lt = l.trim(); return lt ? l.replace(lt, tr(lt)) : l; }).join('\n');
    };
    window.DABCAST_I18N.t = trMsg;
    // Message of a log line ('[failover] …', 'F9A3: …' = prefix kept); unknown = as it is in the file
    const LOG = opts.log || {}, LOG_TPL = compile(LOG), logMemo = new Map();
    const trLog = (s) => LOG[s] ?? tpl(s, LOG_TPL, (x) => { const f = trLog(x); return f !== x ? f : trText(x); }) ?? s;
    window.DABCAST_I18N.log = (s) => {
      let r = logMemo.get(s);
      if (r === undefined) {
        const [, pre, msg] = /^((?:\[[a-z]+\] )?(?:(?:svc:)?[0-9A-F]{4}(?:\/[^\s:]+)?: )?)([\s\S]*)$/.exec(s);
        const f = trLog(msg);
        r = pre + (f !== msg ? f : trText(msg));   // else a message of the page (validation errors…)
        if (logMemo.size > 20000) logMemo.clear();
        logMemo.set(s, r);
      }
      return r;
    };
    for (const fn of ['confirm', 'alert', 'prompt']) {
      const orig = window[fn].bind(window);
      window[fn] = (msg, ...rest) => orig(trMsg(msg), ...rest);
    }

    const skipped = (el) => !!el?.closest(SKIP);
    const doText = (n) => {
      const raw = n.nodeValue; const t = raw.trim();
      if (!t || !/[A-Za-z]/.test(t) || skipped(n.parentElement)) return;
      let f = byLines(t) ?? tr(t);
      if (f === t && /\s{2,}|\n/.test(t)) {   // indented HTML text: sentences on several lines
        const one = t.replace(/\s+/g, ' ');
        f = tr(one);
        if (f === one) f = t.split('\n').map((l) => { const lt = l.trim(); return lt ? l.replace(lt, tr(lt)) : l; }).join('\n');
      }
      if (f !== t) n.nodeValue = raw.replace(t, f);
    };
    const doAttrs = (el) => {
      let sk;
      for (const a of ATTRS) {
        const v = el.getAttribute(a);
        if (!v || !/[A-Za-z]/.test(v)) continue;
        if (sk === undefined) sk = skipped(el);
        if (sk) return;
        const f = trMsg(v); if (f !== v) el.setAttribute(a, f);
      }
    };
    const doEl = (el) => {
      doAttrs(el);
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      let n; while ((n = w.nextNode())) { if (n.nodeType === 3) doText(n); else doAttrs(n); }
    };
    const run = () => {
      document.title = tr(document.title);
      doEl(document.body);
      new MutationObserver((list) => {
        for (const m of list) {
          if (m.type === 'characterData') doText(m.target);
          else if (m.type === 'attributes') doAttrs(m.target);
          else for (const n of m.addedNodes) { if (n.nodeType === 3) doText(n); else if (n.nodeType === 1) doEl(n); }
        }
      }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    };
    if (document.body) run(); else document.addEventListener('DOMContentLoaded', run);
  };
  document.write(`<script src="i18n-${lang}.js"></script>`);   // parser-blocking on purpose: no English flash
})();
