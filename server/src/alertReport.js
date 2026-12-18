// Alerts dialog, Report tab: a daily / weekly / monthly summary written in plain sentences from the
// events of the log, sent through the Telegram / webhook channels (no AI, no external service).
// Events come from data/logs/events.log: the logger copies there the WARN / ERROR lines and a few
// INFO ones (isReportEvent), so the report covers months while dabweb.log (DEBUG) covers hours.
// Pure module: reading is async, once per report, never in the watchdog / metadata loops.
import fs from 'node:fs';

export const REPORT_FREQUENCIES = ['off', 'daily', 'weekly', 'monthly'];
export const REPORT_MAX_CHARS = 1700;   // one message: under the Discord limit (2000 with the header) and Telegram (4096)
export const REPORT_MAX_PARTS = 3;      // a long report is sent in up to 3 messages, cut on a line
export const EVENTS_MAX_SIZE = 2 * 1024 * 1024;
export const EVENTS_MAX_FILES = 3;
export const EVENTS_STARTED_MSG = 'event journal started';
const LATE_GRACE_MS = 12 * 3600 * 1000;   // a report missed (server off) is still sent up to 12 h late

export function normalizeReportSettings(r) {
  const o = r && typeof r === 'object' ? r : {};
  return {
    frequency: REPORT_FREQUENCIES.includes(o.frequency) ? o.frequency : 'off',
    time: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(o.time || '')) ? o.time : '08:00',
    lastSentAt: typeof o.lastSentAt === 'string' && !Number.isNaN(Date.parse(o.lastSentAt)) ? o.lastSentAt : null,
  };
}

// Lines copied to events.log: every WARN / ERROR, and the INFO lines a report needs
const INFO_EVENTS = [
  [/^mux$/, /^--- (START|STOP) SEQUENCE ---$/],
  [/^web$/, /^WebUI on /],
  [/^update$/, /^(Update installed|Installing DABcast )/],
  [/^probe$/, /switching back to main/],
  [/^svc:[^:]+$/, /^(manual restart|failover: \d+ crashes — switching)/],
  [/^report$/, new RegExp(`^${EVENTS_STARTED_MSG}$`)],
];
export function isReportEvent(level, scope, msg) {
  const lvl = String(level).toUpperCase();
  if (lvl === 'WARN' || lvl === 'ERROR') return true;
  if (lvl !== 'INFO') return false;
  const s = String(scope), m = String(msg);
  return INFO_EVENTS.some(([sc, re]) => sc.test(s) && re.test(m));
}

// ── schedule (server local time) ──
// latest scheduled time ≤ now: daily at HH:MM, weekly on Monday, monthly on the 1st
export function lastScheduledAt(cfg, now = new Date()) {
  const [h, m] = cfg.time.split(':').map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  if (cfg.frequency === 'weekly') {
    while (d.getDay() !== 1 || d > now) d.setDate(d.getDate() - 1);
  } else if (cfg.frequency === 'monthly') {
    d.setDate(1);
    if (d > now) d.setMonth(d.getMonth() - 1);
  } else if (d > now) {
    d.setDate(d.getDate() - 1);
  }
  return d;
}
export function periodStart(frequency, end) {
  const d = new Date(end);
  if (frequency === 'weekly') d.setDate(d.getDate() - 7);
  else if (frequency === 'monthly') d.setMonth(d.getMonth() - 1);
  else d.setDate(d.getDate() - 1);
  return d;
}
// scheduled time to report now, or null (off, already sent, or more than 12 h late)
export function reportDue(cfg, now = new Date()) {
  if (cfg.frequency === 'off') return null;
  const at = lastScheduledAt(cfg, now);
  if (cfg.lastSentAt && Date.parse(cfg.lastSentAt) >= at.getTime()) return null;
  if (now - at > LATE_GRACE_MS) return null;
  return at;
}

// ── reading ──
const LINE_RE = /^\[([^\]]+)\] \[([A-Z]+)\] \[([^\]]+)\] (.*)$/;
export function parseEventLine(line) {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const t = Date.parse(m[1]);
  if (Number.isNaN(t)) return null;
  let msg = m[4], n = 1;
  const rep = /^\[repeated (\d+)x\] /.exec(msg);
  if (rep) { n = Number(rep[1]) + 1; msg = msg.slice(rep[0].length); }
  return { t, level: m[2], scope: m[3], msg, n };
}
// Log panel, Errors tab (reads events.log): only the lines written at or after sinceMs, so the Clear button
// of the Log panel hides older errors without deleting the report history. Lines without a time are kept.
export function eventLinesSince(text, sinceMs) {
  if (!sinceMs) return text;
  return text.split('\n').filter((line) => {
    const m = /^\[([^\]]+)\]/.exec(line);
    const t = m ? Date.parse(m[1]) : NaN;
    return Number.isNaN(t) || t >= sinceMs;
  }).join('\n');
}
// events of [from, to) from events.log and its rotations; coverFrom = first time recorded when the
// journal does not reach back to `from` (started recently, or its oldest lines rotated away)
export async function readEvents(eventsPath, from, to) {
  const files = [];
  for (let i = EVENTS_MAX_FILES; i >= 1; i--) files.push(`${eventsPath}.${i}`);
  files.push(eventsPath);
  const events = [];
  let oldest = null;
  for (const f of files) {
    let text;
    try { text = await fs.promises.readFile(f, 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    for (const line of lines) {
      const e = parseEventLine(line);
      if (!e) continue;
      if (!oldest) oldest = { e, file: f };
      if (e.t >= from.getTime() && e.t < to.getTime()) events.push(e);
    }
  }
  let coverFrom = null;
  if (!oldest) coverFrom = to;
  else if (oldest.e.t > from.getTime() && (oldest.e.msg === EVENTS_STARTED_MSG || oldest.file === `${eventsPath}.${EVENTS_MAX_FILES}`)) {
    coverFrom = new Date(oldest.e.t);
  }
  return { events, coverFrom };
}

// ── writing ──
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const p2 = (n) => String(n).padStart(2, '0');
const hhmm = (d) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const dayLabel = (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;

// colour marks, readable on phones (messaging apps have no text colour): 🔴 error, 🟠 station problem,
// 🟡 system warning, 🟢 nothing to report; the preview of app.js colours the lines from them
function headerLine(frequency, from, to, manual) {
  return `📋 ${headerText(frequency, from, to, manual)}`;
}
function headerText(frequency, from, to, manual) {
  const end = new Date(to.getTime() - 1);
  if (manual) return `Report — ${frequency === 'weekly' ? 'last 7 days' : frequency === 'monthly' ? 'last month' : 'last 24 h'} (until ${dayLabel(to)} ${hhmm(to)})`;
  if (frequency === 'monthly') return `Monthly report — ${MONTHS_LONG[from.getMonth()]} ${from.getFullYear()}`;
  if (frequency === 'weekly') return `Weekly report — ${dayLabel(from)} to ${dayLabel(end)}, ${end.getFullYear()}`;
  return `Daily report — ${DAYS[from.getDay()]} ${dayLabel(from)} ${hhmm(from)} to ${DAYS[to.getDay()]} ${dayLabel(to)} ${hhmm(to)}`;
}

// a message as a kind: no URL, numbers, quoted names — "odr-dabmod crashed (code=N)"
function kindOf(msg) {
  return String(msg)
    .replace(/^\[[a-z]+\] /i, '')
    .replace(/https?:\/\/\S+/g, 'URL')
    .replace(/"[^"]*"/g, '"…"')
    .replace(/\d+/g, 'N')
    .slice(0, 70);
}

export function buildReport({ events, coverFrom = null, services = [], from, to, frequency = 'daily', manual = false }) {
  const short = to - from <= 26 * 3600 * 1000;
  const when = (t) => { const d = new Date(t); return short ? hhmm(d) : `${dayLabel(d)} ${hhmm(d)}`; };
  const bucket = (t) => { const d = new Date(t); return short ? `${p2(d.getHours())}:00` : dayLabel(d); };
  // up to 5 times listed, else the first and the last
  const times = (list) => (list.length > 5 ? `first ${when(list[0])}, last ${when(list[list.length - 1])}` : list.map(when).join(', '));
  const x = (n) => `${n}×`;

  const svc = new Map();
  const svcOf = (id) => {
    if (!svc.has(id)) svc.set(id, { crashes: [], toBackup: [], toMain: [], manual: [], noData: [], underruns: 0, meta: new Map(), other: new Map(), error: false });
    return svc.get(id);
  };
  const add = (map, key, e) => {
    const g = map.get(key) || { n: 0, buckets: new Map(), first: e.t, last: e.t, level: e.level };
    g.n += e.n; g.last = e.t;
    if (e.level === 'ERROR') g.level = 'ERROR';
    g.buckets.set(bucket(e.t), (g.buckets.get(bucket(e.t)) || 0) + e.n);
    map.set(key, g);
  };
  const glob = { starts: [], stops: [], restarts: [], updates: [], latest: null, issues: new Map() };

  for (const e of events) {
    let id = null, sub = '', msg = e.msg;
    const sm = /^svc:([^:]+)(?::(.+))?$/.exec(e.scope);
    if (sm) { id = sm[1]; sub = sm[2] || ''; }
    else if (e.scope === 'probe') {
      const pm = /^svc:([^:]+): (.*)$/.exec(msg);
      if (pm) { id = pm[1]; msg = pm[2]; }
    }
    if (id) {
      const s = svcOf(id);
      if ((sub === 'audioenc' || sub === 'padenc') && /^exit:/.test(msg)) continue;   // told by "encoder died"
      if (sub === 'meta') { if (e.level !== 'INFO') add(s.meta, kindOf(msg), e); continue; }
      if (/^encoder died/.test(msg)) { s.crashes.push(e.t); s.error = true; continue; }
      if (/switching main => backup/.test(msg)) { s.toBackup.push(e.t); continue; }
      if (/switching backup => main|switching back to main|trying main again/.test(msg)) { s.toMain.push(e.t); continue; }
      if (/^manual restart/.test(msg)) { s.manual.push(e.t); continue; }
      if (/gets no data/.test(msg)) { s.noData.push(e.t); s.error = true; continue; }
      const ur = /input underruns: \+(\d+)/.exec(msg);
      if (ur) { s.underruns += Number(ur[1]); continue; }
      if (e.level !== 'INFO') { add(s.other, kindOf(msg), e); if (e.level === 'ERROR') s.error = true; }
      continue;
    }
    if (e.scope === 'mux' && /START SEQUENCE/.test(msg)) { glob.starts.push(e.t); continue; }
    if (e.scope === 'mux' && /STOP SEQUENCE/.test(msg)) { glob.stops.push(e.t); continue; }
    if (e.scope === 'web' && /^WebUI on /.test(msg)) { glob.restarts.push(e.t); continue; }
    if (e.scope === 'report') continue;
    if (e.scope === 'update') {
      const inst = /^Installing DABcast (\S+)\.\.\./.exec(msg);
      if (inst) { glob.updates.push({ t: e.t, v: inst[1] }); continue; }
      const av = /^New version available: (\S+)/.exec(msg);
      if (av) { glob.latest = av[1]; continue; }
      if (e.level === 'INFO') continue;
    }
    if (e.level === 'INFO') continue;
    if (/^mux:/.test(e.scope) && e.scope !== 'mux:odr-dabmux' && /^exit:/.test(msg)) continue;
    add(glob.issues, `${e.scope}|${kindOf(msg)}`, e);
  }

  const lines = [headerLine(frequency, from, to, manual)];
  if (coverFrom) lines.push(`(events recorded only since ${dayLabel(coverFrom)} ${hhmm(coverFrom)})`);
  if (!events.some((e) => e.level !== 'INFO')) lines.push('', '🟢 Nothing to report: no warning or error in the period.');

  // multiplex and system first: when the text is cut, the station details go, not these lines
  const mux = [];
  if (glob.starts.length) mux.push(`started ${x(glob.starts.length)} (${times(glob.starts)})`);
  if (glob.stops.length) mux.push(`stopped ${x(glob.stops.length)} (${times(glob.stops)})`);
  lines.push('', `📡 Multiplex: ${mux.length ? mux.join(', ') : 'no start or stop'}`);
  const issues = [...glob.issues].sort((a, b) => b[1].n - a[1].n);
  for (const [key, g] of issues.slice(0, 5)) {
    const [scope, kind] = key.split('|');
    lines.push(`${g.level === 'ERROR' ? '🔴' : '🟡'} ${scope}: "${kind}" ${x(g.n)} (${g.n > 1 ? `first ${when(g.first)}, last ${when(g.last)}` : when(g.first)})`);
  }
  if (issues.length > 5) lines.push(`  +${issues.length - 5} other kinds of messages (see the log)`);
  if (glob.restarts.length) lines.push(`🔄 DABcast restarted ${x(glob.restarts.length)}: ${times(glob.restarts)}`);
  for (const u of glob.updates) lines.push(`⬆️ Update to ${u.v} installed (${when(u.t)})`);
  if (glob.latest) lines.push(`🆕 New version available: ${glob.latest}`);

  // stations: errors first, then warnings; underruns alone and unknown codes on one line each
  const known = (id) => services.some((v) => v.id === id);
  const name = (id) => services.find((v) => v.id === id)?.name || id;
  const label = (id) => (name(id) !== id ? `${name(id)} (${id})` : id);
  const detailed = (s) => s.crashes.length || s.toBackup.length || s.toMain.length || s.manual.length || s.noData.length || s.meta.size || s.other.size;
  const rank = (id) => (svc.get(id).error ? 0 : 1);
  const order = services.map((v) => v.id).filter((id) => svc.has(id) && detailed(svc.get(id)));
  order.sort((a, b) => rank(a) - rank(b));
  if (order.length) lines.push('');
  // week / month: one line per station, counts and days, no list of times
  const pl = (n, one, many) => `${n} ${n > 1 ? many : one}`;
  const days = (list) => { const a = dayLabel(new Date(list[0])), b = dayLabel(new Date(list[list.length - 1])); return a === b ? a : `${a} → ${b}`; };
  const compactLine = (id, s) => {
    const parts = [];
    if (s.crashes.length) parts.push(`${pl(s.crashes.length, 'encoder stop', 'encoder stops')} (${days(s.crashes)})`);
    if (s.noData.length) parts.push(`${pl(s.noData.length, 'no-data restart', 'no-data restarts')} (${days(s.noData)})`);
    if (s.toBackup.length) parts.push(pl(s.toBackup.length, 'switch to backup', 'switches to backup'));
    if (s.toMain.length) parts.push(`${s.toMain.length} back to main`);
    if (s.manual.length) parts.push(pl(s.manual.length, 'restart by hand', 'restarts by hand'));
    for (const [kind, g] of [...s.meta].sort((a, b) => b[1].n - a[1].n).slice(0, 2)) parts.push(`metadata "${kind}" ${x(g.n)}`);
    for (const [kind, g] of [...s.other].sort((a, b) => b[1].n - a[1].n).slice(0, 2)) parts.push(`${g.level === 'ERROR' ? 'error' : 'warning'} "${kind}" ${x(g.n)}`);
    return `${s.error ? '🔴' : '🟠'} ${label(id)}: ${parts.join(', ')}`;
  };
  for (const id of order) {
    const s = svc.get(id);
    if (!short) { lines.push(compactLine(id, s)); continue; }
    lines.push(`${s.error ? '🔴' : '🟠'} ${label(id)}`);
    if (s.crashes.length) lines.push(`  – encoder stopped ${x(s.crashes.length)}: ${times(s.crashes)}`);
    if (s.noData.length) lines.push(`  – no audio reaching the multiplex, encoder restarted ${x(s.noData.length)}: ${times(s.noData)}`);
    if (s.toBackup.length) lines.push(`  – switched to the backup stream ${x(s.toBackup.length)}: ${times(s.toBackup)}`);
    if (s.toMain.length) lines.push(`  – back on the main stream ${x(s.toMain.length)}: ${times(s.toMain)}`);
    if (s.manual.length) lines.push(`  – restarted by hand ${x(s.manual.length)}: ${times(s.manual)}`);
    for (const [kind, g] of [...s.meta].sort((a, b) => b[1].n - a[1].n).slice(0, 3)) {
      const top = [...g.buckets].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} (${n})`).join(', ');
      lines.push(`  – metadata: "${kind}" ${x(g.n)}${g.buckets.size > 1 ? `, mostly ${top}` : ` at ${top.replace(/ \(\d+\)$/, '')}`}`);
    }
    for (const [kind, g] of [...s.other].sort((a, b) => b[1].n - a[1].n).slice(0, 3)) {
      lines.push(`  – ${g.level === 'ERROR' ? 'error' : 'warning'}: "${kind}" ${x(g.n)} (${g.n > 1 ? `first ${when(g.first)}, last ${when(g.last)}` : when(g.first)})`);
    }
  }
  const under = services.map((v) => v.id).filter((id) => svc.get(id)?.underruns).sort((a, b) => svc.get(b).underruns - svc.get(a).underruns);
  if (under.length) {
    const shown = under.slice(0, 6).map((id) => `${name(id)} ${svc.get(id).underruns}`).join(', ');
    lines.push(`🔉 Audio dropouts in the multiplex (underruns): ${shown}${under.length > 6 ? ` +${under.length - 6} more` : ''}`);
  }
  const quiet = services.filter((v) => !svc.has(v.id)).length;
  if (quiet) lines.push(quiet === services.length ? `🟢 All services (${quiet}): nothing to report` : `🟢 ${quiet} other service${quiet > 1 ? 's' : ''}: nothing to report`);
  const gone = [...svc.keys()].filter((id) => !known(id));
  if (gone.length) lines.push(`(also events of codes no longer in the multiplex: ${gone.slice(0, 8).join(', ')}${gone.length > 8 ? '…' : ''})`);

  // cut on a line: at most REPORT_MAX_PARTS messages (splitReport), the rest left to the log
  const room = (REPORT_MAX_CHARS - 150) * REPORT_MAX_PARTS;   // room for the header repeated on each part
  let text = '';
  for (let i = 0; i < lines.length; i++) {
    const next = text ? `${text}\n${lines[i]}` : lines[i];
    if (next.length > room) return `${text}\n… (${lines.length - i} more line${lines.length - i > 1 ? 's' : ''}, see the log)`;
    text = next;
  }
  return text;
}

// One report → messages of at most REPORT_MAX_CHARS, cut on a line; several parts are marked
// "(1/2)" on the first line and start with "(2/2) <header>" after.
export function splitReport(text, max = REPORT_MAX_CHARS) {
  const lines = String(text).split('\n');
  const header = lines[0];
  const budget = max - header.length - 12;   // each part may carry "(2/3) <header>"
  const parts = [];
  let cur = [];
  let len = 0;
  for (const l of lines) {
    const line = l.length > budget ? `${l.slice(0, budget - 1)}…` : l;
    if (cur.length && len + 1 + line.length > budget) {
      // a station block ("⚠ name" + its "  – …" lines) stays in one message: move it to the next one
      let k = cur.length;
      if (line.startsWith('  ')) { while (k > 0 && cur[k - 1].startsWith('  ')) k--; k--; }
      if (k <= 0) k = cur.length;   // block longer than a message: cut it anyway
      const moved = cur.slice(k);
      parts.push(cur.slice(0, k));
      cur = moved;
      len = moved.join('\n').length;
    }
    len += (cur.length ? 1 : 0) + line.length;
    cur.push(line);
  }
  if (cur.length) parts.push(cur);
  if (parts.length === 1) return [parts[0].join('\n')];
  return parts.map((p, i) => (i === 0
    ? [`${p[0]} (1/${parts.length})`, ...p.slice(1)]
    : [`(${i + 1}/${parts.length}) ${header}`, ...p.filter((l, k) => k > 0 || l !== '')]).join('\n'));
}
