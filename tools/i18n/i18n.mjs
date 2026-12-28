#!/usr/bin/env node
// DABcast interface translations — development tool (not shipped). See README.md.
//
//   node i18n.mjs status [code]                      texts of the interface vs each dictionary
//   node i18n.mjs todo <code> [file.tsv]             missing texts → TSV to fill (English <TAB> translation)
//   node i18n.mjs apply <code> <file.tsv> [--name N] TSV → web/i18n-<code>.js (created if needed, + LANGS line)
//   node i18n.mjs ui-check <code> --url U --user X --pass Y [--out file.tsv]
//                                                   opens every window in a headless Chromium, lists the
//                                                   texts still in English (dynamic ones the extractor misses)
//
// TSV: one text per line, 'English<TAB>translation[<TAB>note]'. Translation '=' = keep the English text on
// purpose (codes, names: not reported again). Empty translation = skipped. Lines starting with '#' = comments.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WEB = path.join(ROOT, 'web');
const langFile = (code) => path.join(WEB, `i18n-${code}.js`);
const die = (msg) => { console.error(msg); process.exit(1); };

// ── 1. Texts of the interface ─────────────────────────────────────────────────────────────────────────
// UI: string / template literals of app.js and login.js, text and title / placeholder / aria-label /
// data-detail / alt of the HTML ('${x}' → '{0}'). Server: messages that can reach the page (thrown errors,
// { error } answers, lastError, validation lists). Code-like strings (selectors, ids, URLs…) are left out.
const ATTRS = ['title', 'placeholder', 'aria-label', 'data-detail', 'alt'];
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&nbsp;/g, '\u00a0').replace(/&hellip;/g, '…').replace(/&mdash;/g, '—').replace(/&times;/g, '×');
const norm = (s) => decode(s).replace(/\s+/g, ' ').trim();
const looksLikeCode = (s) => {
  if (/^[#.[]/.test(s)) return true;                                   // selectors
  if (/^(https?:|\/|\.\/)/.test(s)) return true;                       // URLs, paths
  if (/^[\w-]+\.(js|json|png|jpe?g|svg|mux|ini|zip|log|css|html)$/i.test(s)) return true;
  if (/^[a-z-]+:\s*[^ ]+;/.test(s)) return true;                       // inline CSS
  if (!/\s/.test(s)) {
    if (/[_.:=/(){};]/.test(s) && !/…$/.test(s)) return true;          // identifiers, ids
    if (/^[a-z]+[A-Z]\w*$/.test(s)) return true;                       // camelCase
    if (/^[a-z][a-z0-9-]*$/.test(s)) return true;                      // single lower-case word: ui-check finds the real ones
    if (/^[A-Z0-9_]{2,}$/.test(s) && /_/.test(s)) return true;
  }
  return false;
};
function extract() {
  const keys = new Map();
  const add = (k, src) => {
    k = norm(k);
    if (!k || !/[A-Za-z]{2}/.test(k) || /^\{\d+\}$/.test(k) || looksLikeCode(k)) return;
    if (!keys.has(k)) keys.set(k, src);
  };
  const segments = (str, src) => {   // HTML-ish string → text pieces + attribute values
    const tagRe = /<[^>]*>/g; let last = 0; let m;
    while ((m = tagRe.exec(str))) {
      add(str.slice(last, m.index), src);
      for (const a of ATTRS) { const r = new RegExp(`\\s${a}="([^"]*)"`, 'g'); let am; while ((am = r.exec(m[0]))) add(am[1], src); }
      last = m.index + m[0].length;
    }
    add(str.slice(last), src);
  };
  const tplText = (n) => {   // literal → [text] ('${…}' → '{n}', a ? b : c → both)
    if (!n) return [];
    if (n.type === 'Literal' && typeof n.value === 'string') return [n.value];
    if (n.type === 'TemplateLiteral') { let k = 0; return [n.quasis.map((q, i) => (q.value.cooked ?? q.value.raw) + (i < n.expressions.length ? `{${k++}}` : '')).join('')]; }
    if (n.type === 'ConditionalExpression') return [...tplText(n.consequent), ...tplText(n.alternate)];
    if (n.type === 'BinaryExpression' && n.operator === '+') { const l = tplText(n.left); const r = tplText(n.right); return [(l[0] ?? '{0}') + (r[0] ?? '{1}')]; }
    return [];
  };
  for (const f of ['web/app.js', 'web/ui-new.js', 'web/login.js']) {
    const ast = acorn.parse(readFileSync(path.join(ROOT, f), 'utf8'), { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowAwaitOutsideFunction: true });
    walk.full(ast, (n) => {
      if (n.type === 'Literal' || n.type === 'TemplateLiteral') for (const s of tplText(n)) segments(s, `${f}:${n.loc.start.line}`);
    });
  }
  for (const f of ['web/index.html', 'web/login.html']) {
    readFileSync(path.join(ROOT, f), 'utf8').split('\n')
      .forEach((ln, i) => segments(ln.replace(/<script.*?<\/script>|<style.*?<\/style>/g, ''), `${f}:${i + 1}`));
  }
  const files = []; const rd = (d) => { for (const x of readdirSync(d)) { const p = path.join(d, x); if (statSync(p).isDirectory()) rd(p); else if (p.endsWith('.js')) files.push(p); } };
  rd(path.join(ROOT, 'server/src'));
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const ast = acorn.parse(readFileSync(f, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    walk.full(ast, (n) => {
      const at = (x) => { for (const s of tplText(x)) if (s.length > 3) add(s, `${rel}:${n.loc.start.line}`); };
      if ((n.type === 'NewExpression' || n.type === 'CallExpression') && /Error$/.test(n.callee.name || '')) at(n.arguments[0]);
      if (n.type === 'Property' && ['error', 'reason', 'liveError'].includes(n.key?.name || n.key?.value)) at(n.value);
      if (n.type === 'AssignmentExpression' && /lastError|liveError/.test(n.left.property?.name || '')) at(n.right);
      if (n.type === 'VariableDeclarator' && /^(msg|problem|reason|why)$/.test(n.id.name || '')) at(n.init);
      if (n.type === 'CallExpression' && /^(errors|problems|hints)$/.test(n.callee.object?.name || '') && n.callee.property?.name === 'push') {
        const a = n.arguments[0];
        if (a?.type === 'ObjectExpression') at(a.properties.find((p) => p.key?.name === 'text')?.value);   // { level, text } hints
        else at(a);
      }
    });
  }
  return keys;   // Map English → 'file:line'
}

// ── 2. Language files ─────────────────────────────────────────────────────────────────────────────────
// web/i18n-<code>.js = DABCAST_I18N.start({ dictionary }, { same: [...], patterns: (tr, D) => [...] })
function readLang(code) {
  const f = langFile(code);
  if (!existsSync(f)) return null;
  let dict; let opts;
  const DABCAST_I18N = { start: (d, o = {}) => { dict = d; opts = o; } };
  new Function('DABCAST_I18N', readFileSync(f, 'utf8'))(DABCAST_I18N);
  const header = readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 4);
  return { dict, same: opts.same || [], patterns: opts.patterns ? opts.patterns.toString() : null, log: opts.log || {}, header };
}
const GENERIC_PATTERNS = `(tr, D) => [
    // stat card details 'Title: value · sub', chart title + unit
    [/^([A-Za-z. ]{1,24}): (.*)$/, (m, k, v) => { const tk = D[k] ?? k; const tv = tr(v); return tk !== k || tv !== v ? \`\${tk}: \${tv}\` : m; }],
    [/^(.+) \\(([^()]+)\\)$/, (m, k, u) => (D[k] !== undefined || D[u] !== undefined ? \`\${D[k] ?? k} (\${tr(u)})\` : m)],
  ]`;
function writeLang(code, { dict, same, patterns, log, header }, name) {
  const sorted = Object.keys(dict).sort((a, b) => a.localeCompare(b, 'en'));
  const out = [
    ...(header?.length ? header : [
      `// DABcast — ${name || code} dictionary (English text of the interface → ${name || code}). Loaded by i18n.js only in this language.`,
      '// A key with {0}, {1}… is a pattern: each {n} stands for a value (number, name…) kept as it is.',
      '// Written by tools/i18n (node i18n.mjs apply): translations may be edited by hand, keep the format.',
    ]),
    'DABCAST_I18N.start({',
    ...sorted.map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(dict[k])},`),
    '}, {',
    '  // English texts kept as they are on purpose (codes, names…): tools/i18n does not report them as missing',
    `  same: [${[...new Set(same)].sort().map((s) => `\n    ${JSON.stringify(s)},`).join('')}${same.length ? '\n  ' : ''}],`,
    '  // Log lines written by DABcast (Log page, Recent events): the file itself stays in English',
    '  log: {',
    ...Object.keys(log || {}).map((k) => `    ${JSON.stringify(k)}: ${JSON.stringify(log[k])},`),
    '  },',
    '  // Texts built from several pieces (hand-written): [regexp, replacement] tried after the dictionary',
    `  patterns: ${patterns || GENERIC_PATTERNS},`,
    '});',
    '',
  ];
  writeFileSync(langFile(code), out.join('\n'));
}
function langsInEngine() {
  const src = readFileSync(path.join(WEB, 'i18n.js'), 'utf8');
  const m = /const LANGS = (\{[^}]*\});/.exec(src);
  return { src, langs: m ? new Function(`return ${m[1]}`)() : {} };
}
function addLangToEngine(code, name) {
  const { src, langs } = langsInEngine();
  if (langs[code]) return false;
  langs[code] = name;
  const body = Object.entries(langs).map(([c, n]) => `${c}: ${JSON.stringify(n).replace(/^"|"$/g, "'")}`).join(', ');
  writeFileSync(path.join(WEB, 'i18n.js'), src.replace(/const LANGS = \{[^}]*\};/, `const LANGS = { ${body} };`));
  return true;
}
const readTsv = (file) => readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'))
  .map((l) => l.split('\t')).filter((p) => p[0] !== undefined).map(([en, tr]) => [en, (tr ?? '').trim()]);
// '{0} service{1}': {1} is the English plural -s, a language may leave it out (German 'Dienst(e)')
const sameValues = (en, tr) => {
  const a = placeholders(en).split(','); const b = placeholders(tr).split(',');
  return b.every((x) => a.includes(x)) && a.every((x) => b.includes(x) || new RegExp(`[a-z]\\${x}`).test(en));
};
const placeholders = (s) => [...new Set(s.match(/\{\d+\}/g) || [])].sort().join();

// ── 3. Commands ───────────────────────────────────────────────────────────────────────────────────────
const [cmd, ...args] = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };

if (cmd === 'status') {
  const keys = extract();
  const { langs } = langsInEngine();
  const codes = args[0] ? [args[0]] : Object.keys(langs).filter((c) => c !== 'en');
  console.log(`${keys.size} texts in the interface (UI + server messages)`);
  for (const code of codes) {
    const L = readLang(code);
    if (!L) { console.log(`${code}: no web/i18n-${code}.js`); continue; }
    const same = new Set(L.same);
    const missing = [...keys.keys()].filter((k) => L.dict[k] === undefined && !same.has(k));
    const unused = Object.keys(L.dict).filter((k) => !keys.has(k));
    console.log(`${code} (${langs[code] || '?'}): ${Object.keys(L.dict).length} translated, ${same.size} kept in English, ${missing.length} missing, `
      + `${unused.length} not found by the extractor (dynamic texts: keep them)${langs[code] ? '' : ' — not in LANGS of web/i18n.js'}`);
    if (args[0] && missing.length) for (const k of missing.slice(0, 40)) console.log(`  missing: ${k}   (${keys.get(k)})`);
    if (args[0] && missing.length > 40) console.log(`  … ${missing.length - 40} more: node i18n.mjs todo ${code}`);
  }
} else if (cmd === 'todo') {
  const code = args[0] || die('todo <code> [file.tsv]');
  const out = args[1] && !args[1].startsWith('--') ? args[1] : `todo-${code}.tsv`;
  const keys = extract();
  const L = readLang(code) || { dict: {}, same: [] };
  const fr = code !== 'fr' ? readLang('fr') : null;   // the French wording helps a translator (short words chosen)
  const same = new Set(L.same);
  const lines = [`# ${code}: English<TAB>translation<TAB>note — '=' keeps the English text on purpose, empty = later. {0}… must stay.`];
  for (const [k, src] of keys) {
    if (L.dict[k] !== undefined || same.has(k)) continue;
    const hint = fr?.dict[k] ? ` · fr: ${fr.dict[k]}` : '';
    lines.push(`${k}\t\t${src}${hint}`);
  }
  writeFileSync(out, `${lines.join('\n')}\n`);
  console.log(`${lines.length - 1} texts to translate → ${out}`);
} else if (cmd === 'apply') {
  const code = args[0]; const file = args[1];
  if (!code || !file) die('apply <code> <file.tsv> [--name "Own name"]');
  if (!/^[a-z]{2}$/.test(code) || code === 'en') die('code: two lower-case letters (ISO 639-1), not en');
  const L = readLang(code) || { dict: {}, same: [], patterns: null, header: null };
  const name = opt('name');
  let added = 0; let kept = 0; const bad = [];
  for (const [en, tr] of readTsv(file)) {
    if (!tr) continue;
    if (tr === '=') { L.same.push(en); delete L.dict[en]; kept++; continue; }
    if (!sameValues(en, tr)) { bad.push(`${en} → ${tr}`); continue; }
    L.dict[en] = tr; L.same = L.same.filter((k) => k !== en); added++;
  }
  writeLang(code, L, name);
  console.log(`${added} translations and ${kept} kept in English written to web/i18n-${code}.js`);
  if (bad.length) console.log(`Not written ({0}… differ between English and translation):\n  ${bad.join('\n  ')}`);
  if (name && addLangToEngine(code, name)) console.log(`'${code}: ${name}' added to LANGS in web/i18n.js (Settings › Language)`);
  else if (!langsInEngine().langs[code]) console.log(`Not offered yet: run again with --name "Own name" to add it to LANGS in web/i18n.js`);
} else if (cmd === 'ui-check') {
  const { uiCheck } = await import('./ui-check.mjs');
  await uiCheck({ code: args[0] || die('ui-check <code> --url … --user … --pass …'), url: opt('url') || 'http://127.0.0.1:9090',
    user: opt('user'), pass: opt('pass'), out: opt('out') || `ui-${args[0]}.tsv`, readLang });
} else {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 13).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
}
