// DABcast — interface language (English / French). Display only: the English text written by
// index.html / app.js / login.js is the key of i18n-fr.js; a text with no translation stays in English.
// Language: ?lang=fr|en (kept in localStorage 'dabcast.lang'), else the browser's language.
// Never translated: user content (station names, DLS, logs, stream titles…) and server messages.
(() => {
  const q = new URLSearchParams(location.search).get('lang');
  if (q === 'fr' || q === 'en') localStorage.setItem('dabcast.lang', q);
  const lang = localStorage.getItem('dabcast.lang') || ((navigator.language || '').slice(0, 2) === 'fr' ? 'fr' : 'en');

  // Settings dialog: language selector (works in both languages)
  const bindSelect = () => {
    const sel = document.getElementById('s_lang');
    if (!sel) return;
    sel.value = lang;
    sel.addEventListener('change', () => { localStorage.setItem('dabcast.lang', sel.value); location.reload(); });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindSelect); else bindSelect();

  window.DABCAST_I18N = { lang, start: () => {}, t: (s) => s };
  if (lang !== 'fr') return;
  document.documentElement.lang = 'fr';

  // Elements holding user content or raw server text: left as they are
  const SKIP = 'script, style, pre, textarea, code, [translate="no"], .ps, .dls-text, .stream-title, .spi-ps, .sl-name, .sl-dls, '
    + '.pl-name, .pl-dls, .pl-meta, .lv-name, .svc-actbar-name, .meta-live-dls, .sys-ver, [data-pl], .pending-head b, #logoManageServiceName';
  const ATTRS = ['title', 'placeholder', 'aria-label', 'data-detail'];

  window.DABCAST_I18N.start = (FR) => {
    // Patterns: '{0} s ago' → /^(.*?) s ago$/, tried only when the text holds its longest fixed part
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const TPL = [];
    for (const [en, fr] of Object.entries(FR)) {
      if (!/\{\d+\}/.test(en)) continue;
      const parts = en.split(/(\{\d+\})/);
      const order = [];
      const re = new RegExp('^' + parts.map((p) => { const m = /^\{(\d+)\}$/.exec(p); if (!m) return esc(p); order.push(m[1]); return '([\\s\\S]*?)'; }).join('') + '$');
      const anchor = parts.filter((p, i) => i % 2 === 0).sort((a, b) => b.length - a.length)[0];
      if (!/[A-Za-z]{2}/.test(anchor)) continue;   // a pattern with no word of its own would match anything
      TPL.push({ re, anchor, order, fr, glued: /\}\{/.test(en) });   // '{1}{2}': split point ambiguous
    }
    TPL.sort((a, b) => b.anchor.length - a.anchor.length);
    // Hand-written patterns (texts built from several pieces)
    const RX = [
      [/^(.*) \| (\d+) transmitters?: (.*)$/, (m, a, n, l) => `${a} | ${n} émetteur${n > 1 ? 's' : ''} : ${l}`],
      [/^enabled \/ (\d+)$/, 'actifs / $1'],
      [/^running \/ (\d+)$/, 'en marche / $1'],
      [/^Disk ([\d.]+ G) free$/, 'Disque $1 libres'],
      [/^([\d.]+) GB free$/, '$1 Go libres'],
      [/^DLS text · (\d+) cover art$/, 'texte DLS · $1 pochettes'],
      [/^healthy · (\d+) glitching · (\d+) no audio$/, 'sains · $1 instables · $2 sans son'],
      [/^(\d+) warning · (\d+) error · (\d+) mux input$/, '$1 alerte · $2 erreur · $3 entrée mux'],
      [/^Start mux at boot · (ON|OFF)$/, 'Démarrage auto · $1'],
      [/^buffer (.*)$/, (m, v) => `tampon ${tr(v)}`],
      [/^Language (0x[0-9A-F]{2} - .*)$/, (m, l) => `Langue ${FR[l] || l}`],
      [/^([A-Za-z. ]{1,24}): (.*)$/, (m, k, v) => { const tk = FR[k] ?? k; const tv = tr(v); return tk !== k || tv !== v ? `${tk} : ${tv}` : m; }],   // stat card details "Title: value · sub"
      [/^(.+) \(([^()]+)\)$/, (m, k, u) => (FR[k] !== undefined ? `${FR[k]} (${u})` : m)],   // chart title + unit
    ];
    const tpl = (s) => {
      for (const t of TPL) {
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
    const tr = (s) => {
      let r = memo.get(s);
      if (r === undefined) { if (memo.size > 20000) memo.clear(); r = tr0(s); memo.set(s, r); }
      return r;
    };
    // Multi-line messages (confirm / alert / titles): line by line when the whole text is not known
    const trMsg = (s) => {
      if (typeof s !== 'string') return s;
      const t = s.trim(); const f = tr(t);
      if (f !== t) return s.replace(t, f);
      if (!s.includes('\n')) return s;
      return s.split('\n').map((l) => { const lt = l.trim(); return lt ? l.replace(lt, tr(lt)) : l; }).join('\n');
    };
    window.DABCAST_I18N.t = trMsg;
    for (const fn of ['confirm', 'alert', 'prompt']) {
      const orig = window[fn].bind(window);
      window[fn] = (msg, ...rest) => orig(trMsg(msg), ...rest);
    }

    const skipped = (el) => !!el?.closest(SKIP);
    const doText = (n) => {
      const raw = n.nodeValue; const t = raw.trim();
      if (!t || !/[A-Za-z]/.test(t) || skipped(n.parentElement)) return;
      let f = tr(t);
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
  document.write('<script src="i18n-fr.js"></script>');
})();
