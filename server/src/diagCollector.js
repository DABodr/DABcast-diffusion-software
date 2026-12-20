// Sys. info › Advanced diagnostics: system and radio history in RAM, read-only, to find what goes with
// odr-dabmux underruns. Own timers, independent of the browsers; nothing written to disk; never acts on
// the broadcast (it only reads /proc, /sys and the dabmux management port through the shared cache).
// System every 1 s, radios every 2 s; last hour kept at full rate, 24 h at 30 s (min / max / avg / sum).
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';

const fsp = fs.promises;
const FINE_SYS = 3600;          // 1 h at 1 s
const FINE_RADIO = 1800;        // 1 h at 2 s
const COARSE_MS = 30000;        // 24 h at 30 s
const COARSE = 2880;
const MAX_EVENTS = 5000;
const MAX_RADIOS = 64;
const STARTUP_IGNORE_MS = 60000; // start-up prebuffering underruns ignored (as underrunReport)
const CLK_TCK = 100;            // USER_HZ, 100 on every Linux DABcast targets
const NCPU = Math.max(1, os.availableParallelism?.() || os.cpus().length || 1);

// metric name → aggregation used for the 30 s buckets
export const SYS_METRICS = {
  cpu: 'avg', cpuMax: 'max', cpuCoreMax: 'max', iowait: 'avg', load1: 'avg', memPct: 'avg', swapMb: 'max',
  tempC: 'max', freqMhz: 'min', diskReadKBs: 'avg', diskWriteKBs: 'avg', diskBusyPct: 'max',
  netRxKbps: 'avg', netTxKbps: 'avg', netErr: 'sum', psiCpu: 'max', psiIo: 'max', psiMem: 'max',
  odrCpu: 'avg', dabmuxCpu: 'max',
};
export const RADIO_METRICS = {
  minFillMs: 'min', maxFillMs: 'max', underruns: 'sum', overruns: 'sum', state: 'max', peakDb: 'max', encCpu: 'max',
  warm: 'min',   // 1 = input past its first 60 s (start-up prebuffering over)
};
// worst state wins in a bucket: 0 streaming, 1 unstable, 2 silence, 3 no data
const STATE_CODE = { Streaming: 0, Unstable: 1, Silence: 2, Silent: 2, NoData: 3 };   // odr-dabmux says "Silent (3)"

// Fixed-size ring of samples; one Float64Array per metric (NaN = no value), one for the times.
export class Ring {
  constructor(names, capacity) {
    this.names = names;
    this.cap = capacity;
    this.t = new Float64Array(capacity);
    this.v = Object.fromEntries(names.map((n) => [n, new Float64Array(capacity).fill(NaN)]));
    this.n = 0;
    this.head = 0;   // next write
  }
  push(t, values) {
    this.t[this.head] = t;
    for (const k of this.names) { const x = values[k]; this.v[k][this.head] = Number.isFinite(x) ? x : NaN; }
    this.head = (this.head + 1) % this.cap;
    if (this.n < this.cap) this.n++;
  }
  // samples with from <= t <= to, oldest first: { t: [...], <metric>: [...] } (null for no value)
  slice(from = -Infinity, to = Infinity) {
    const out = { t: [] };
    for (const k of this.names) out[k] = [];
    const start = (this.head - this.n + this.cap) % this.cap;
    for (let i = 0; i < this.n; i++) {
      const j = (start + i) % this.cap;
      const t = this.t[j];
      if (t < from || t > to) continue;
      out.t.push(t);
      for (const k of this.names) { const x = this.v[k][j]; out[k].push(Number.isNaN(x) ? null : Math.round(x * 100) / 100); }
    }
    return out;
  }
  firstTime() { return this.n ? this.t[(this.head - this.n + this.cap) % this.cap] : null; }
}

// 30 s buckets: values folded with each metric's aggregation, pushed to the coarse ring when the bucket ends
export class Downsampler {
  constructor(aggs, ring, bucketMs = COARSE_MS) {
    this.aggs = aggs; this.ring = ring; this.bucketMs = bucketMs; this.bucket = null;
  }
  add(t, values) {
    const b = Math.floor(t / this.bucketMs) * this.bucketMs;
    if (this.bucket && this.bucket.t !== b) this.flush();
    if (!this.bucket) this.bucket = { t: b, acc: {}, cnt: {} };
    for (const [k, agg] of Object.entries(this.aggs)) {
      const x = values[k];
      if (!Number.isFinite(x)) continue;
      const a = this.bucket.acc[k];
      this.bucket.cnt[k] = (this.bucket.cnt[k] || 0) + 1;
      if (a === undefined) this.bucket.acc[k] = x;
      else if (agg === 'max') this.bucket.acc[k] = Math.max(a, x);
      else if (agg === 'min') this.bucket.acc[k] = Math.min(a, x);
      else this.bucket.acc[k] = a + x;   // sum / avg
    }
  }
  flush() {
    if (!this.bucket) return;
    const out = {};
    for (const [k, agg] of Object.entries(this.aggs)) {
      const a = this.bucket.acc[k];
      out[k] = a === undefined ? NaN : (agg === 'avg' ? a / this.bucket.cnt[k] : a);
    }
    this.ring.push(this.bucket.t + this.bucketMs / 2, out);
    this.bucket = null;
  }
}

// ── /proc and /sys parsers (pure, tested) ──
export function parseProcStat(text) {
  const cpus = [];
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('cpu')) continue;
    const f = line.trim().split(/\s+/);
    const n = f.slice(1).map(Number);
    const idle = n[3] + (n[4] || 0);
    cpus.push({ name: f[0], total: n.reduce((a, b) => a + b, 0), idle, iowait: n[4] || 0 });
  }
  return cpus;   // [0] = all CPUs
}
export function parseMeminfo(text) {
  const get = (k) => { const m = String(text).match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')); return m ? Number(m[1]) : null; };
  const total = get('MemTotal'), avail = get('MemAvailable'), st = get('SwapTotal'), sf = get('SwapFree');
  return { memPct: total && avail != null ? (1 - avail / total) * 100 : null, swapMb: st != null && sf != null ? (st - sf) / 1024 : null };
}
const WHOLE_DISK = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;
export function parseDiskstats(text) {
  let rd = 0, wr = 0, busy = 0;
  for (const line of String(text).split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 14 || !WHOLE_DISK.test(f[2])) continue;
    rd += Number(f[5]); wr += Number(f[9]); busy = Math.max(busy, Number(f[12]));   // sectors, ms doing I/O
  }
  return { rdSectors: rd, wrSectors: wr, busyMs: busy };
}
export function parseNetDev(text) {
  let rx = 0, tx = 0, err = 0;
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m || m[1] === 'lo') continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 12) continue;
    rx += f[0]; tx += f[8]; err += f[2] + f[3] + f[10] + f[11];
  }
  return { rx, tx, err };
}
export function parsePressure(text) {   // "some avg10=… total=<µs>" → stalled µs counter
  const m = String(text).match(/^some .*total=(\d+)/m);
  return m ? Number(m[1]) : null;
}
export function parsePidStat(text) {    // utime + stime in clock ticks (fields 14, 15, after the "(comm)")
  const s = String(text);
  const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
  return Number(f[11]) + Number(f[12]);
}
// Raspberry Pi firmware flags (get_throttled): current bits 0-3
export function throttleText(v) {
  const bits = [[1, 'under-voltage'], [2, 'frequency capped'], [4, 'throttled'], [8, 'soft temperature limit']];
  return bits.filter(([b]) => v & b).map(([, t]) => t).join(', ');
}

// odr-dabmux fill (bytes) → ms of audio: bytes × 8 / kbit/s. Before its first data an input reports
// min_fill = SIZE_MAX (2^64 − 1, 'no measure yet'): anything above 1e9 bytes is not a fill → null
// (was 1.7e18 ms in the export and a false 'sudden buffer drop' hint at the first real value).
export const fillMs = (bytes, kbps) => (Number.isFinite(bytes) && bytes >= 0 && bytes <= 1e9 && kbps > 0 ? bytes * 8 / kbps : null);

// log line → diagnostic event (or null). Underruns come from the dabmux counters, not from the log.
export function classifyLogEvent({ level, scope, message }) {
  const msg = String(message || '');
  const lvl = String(level || '');
  if (scope === 'mux' && /START SEQUENCE/.test(msg)) return { kind: 'mux', text: 'Multiplex start' };
  if (scope === 'mux' && /STOP SEQUENCE/.test(msg)) return { kind: 'mux', text: 'Multiplex stop' };
  const m = String(scope || '').match(/^svc:([^:]+)$/);
  if (m) {
    if (/encoder died/.test(msg)) return { kind: 'crash', svc: m[1], text: msg };
    if (/switching|failover|back to main|back on (air|main)|NoData|restart/i.test(msg) && lvl !== 'DEBUG') return { kind: 'stream', svc: m[1], text: msg };
  }
  if (lvl !== 'WARN' && lvl !== 'ERROR') return null;
  if (/input underruns|:meta$|\]\s*exit: code=/.test(`${msg} ${scope}`) || /:meta$/.test(scope || '') || /:(audioenc|padenc)$/.test(scope || '')) return null;
  const s2 = String(scope || '').match(/^svc:([^:]+)/);
  return { kind: lvl === 'ERROR' ? 'error' : 'warn', svc: s2 ? s2[1] : undefined, text: `${scope}: ${msg}` };
}

// ── hints: correlations, never presented as causes ──
// series: radio fine slice; events: [{t, kind, svc}]; returns [{ level, text }]
export function radioHints(series, events, { svcId, others = [] } = {}) {
  const hints = [];
  const unders = events.filter((e) => e.kind === 'underrun' && e.svc === svcId);
  if (!unders.length) {
    hints.push({ level: 'ok', text: 'No underrun in this period.' });
  } else {
    // periodic: ≥ 3 bursts at nearly regular intervals. Underruns less than 30 s apart are one burst (a stream
    // gap gives several events 2 s apart: compared one by one, the gaps alternated 2 s / 15 min, never "regular")
    const bursts = [];
    for (const e of unders) if (!bursts.length || e.t - bursts[bursts.length - 1].last > 30000) bursts.push({ t: e.t, last: e.t }); else bursts[bursts.length - 1].last = e.t;
    if (bursts.length >= 3) {
      const gaps = bursts.slice(1).map((b, i) => b.t - bursts[i].t);
      const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
      if (mean > 60000 && sd / mean < 0.25) hints.push({ level: 'warn', text: `Underruns come back at regular intervals (${bursts.length} bursts, about every ${fmtDur(mean)}): possible periodic cause — the source (stream, playlist or session renewed), a periodic task, or clock drift. A larger ZMQ buffer may help; drift compensation (-D, VLC mode) if the buffer also slowly empties.` });
    }
    // simultaneous with other radios (same 10 s)
    const shared = unders.filter((u) => others.some((o) => o.kind === 'underrun' && o.svc !== svcId && Math.abs(o.t - u.t) <= 10000));
    if (shared.length >= Math.max(1, unders.length / 2)) hints.push({ level: 'warn', text: `${shared.length} of ${unders.length} underruns happened at the same time on other radios: look for a common cause (CPU, disk, network, the multiplex itself).` });
    else hints.push({ level: 'info', text: 'Underruns mostly on this radio alone: look at its stream and its encoder (stream pauses, server, encoder restarts).' });
  }
  // slow drain of the buffer (min fill trend over the streaming samples)
  const pts = [];
  for (let i = 0; i < series.t.length; i++) if (series.minFillMs[i] != null && (series.state[i] ?? 0) <= 1) pts.push([series.t[i], series.minFillMs[i]]);
  if (pts.length >= 60 && pts[pts.length - 1][0] - pts[0][0] >= 10 * 60000) {
    const slope = linSlope(pts) * 60000;   // ms per minute
    if (slope < -5) hints.push({ level: 'warn', text: `The buffer slowly empties (about ${Math.round(-slope)} ms per minute): possible clock drift (the source sends a little slower than the DAB clock).` });
    else if (slope > 5) hints.push({ level: 'info', text: `The buffer slowly fills (about ${Math.round(slope)} ms per minute): the source sends a little faster; overruns may follow.` });
  }
  // sudden drops: min fill falls by > 60 % between two samples while it was healthy — all of them counted
  const drops = [];
  for (let i = 1; i < series.t.length; i++) {
    const a = series.minFillMs[i - 1], b = series.minFillMs[i];
    if (a != null && b != null && a > 200 && b < a * 0.4) drops.push(series.t[i]);
  }
  if (drops.length) {
    const at = new Date(drops[drops.length - 1]).toLocaleTimeString();
    hints.push({ level: 'info', text: drops.length === 1 ? `Sudden buffer drop at ${at}: possible stream interruption.` : `${drops.length} sudden buffer drops (last at ${at}): possible stream interruptions.` });
  }
  return hints;
}
export function systemHints(sys, events) {
  const hints = [];
  const unders = events.filter((e) => e.kind === 'underrun');
  const near = (t, key, test) => { for (let i = 0; i < sys.t.length; i++) if (Math.abs(sys.t[i] - t) <= 5000 && sys[key][i] != null && test(sys[key][i])) return true; return false; };
  const cpuHit = unders.filter((u) => near(u.t, 'cpuMax', (x) => x >= 90) || near(u.t, 'cpuCoreMax', (x) => x >= 98));
  const ioHit = unders.filter((u) => near(u.t, 'diskBusyPct', (x) => x >= 80) || near(u.t, 'iowait', (x) => x >= 20));
  if (cpuHit.length) hints.push({ level: 'warn', text: `${cpuHit.length} underrun(s) within 5 s of a CPU peak: possible processing delay.` });
  if (ioHit.length) hints.push({ level: 'warn', text: `${ioHit.length} underrun(s) within 5 s of heavy disk activity: possible system disturbance.` });
  const thr = events.filter((e) => e.kind === 'throttle');
  if (thr.length) hints.push({ level: 'warn', text: `Raspberry Pi power / temperature flags seen ${thr.length} time(s) (under-voltage or throttling).` });
  if (unders.length && !cpuHit.length && !ioHit.length) hints.push({ level: 'info', text: 'No CPU or disk peak next to the underruns: the system load does not look involved.' });
  return hints;
}
function linSlope(pts) {
  const n = pts.length, t0 = pts[0][0];
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [t, y] of pts) { const x = t - t0; sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const d = n * sxx - sx * sx;
  return d ? (n * sxy - sx * sy) / d : 0;
}
function fmtDur(ms) { const s = Math.round(ms / 1000); return s >= 120 ? `${Math.round(s / 60)} min` : `${s} s`; }

// ── collector ──
// getMux() → { running, inputs: { <svcId>: { minFill, maxFill, underruns, overruns, state, peakLeft, peakRight } } } | null
// getServices() → [{ id, name, kbps }] (services ON);  getPids() → [{ key, pid }]
export function createDiagCollector({ getMux, getServices, getPids, now = () => Date.now() }) {
  const sysFine = new Ring(Object.keys(SYS_METRICS), FINE_SYS);
  const sysCoarse = new Ring(Object.keys(SYS_METRICS), COARSE);
  const sysDown = new Downsampler(SYS_METRICS, sysCoarse);
  const radios = new Map();   // id → { name, fine, coarse, down, lastU, lastO, lastSeen }
  const events = [];
  let prev = null, prevPid = new Map(), thermal = null, throttlePath = undefined, lastThrottle = 0, throttleAt = 0;
  let sysTimer = null, radioTimer = null, sysBusy = false, radioBusy = false, odrCpuNow = { odr: null, dabmux: null, perSvc: new Map() };

  const pushEvent = (e) => { events.push(e); if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS); };
  const read = (p) => fsp.readFile(p, 'utf8').catch(() => null);

  async function thermalZones() {
    if (thermal) return thermal;
    try { thermal = (await fsp.readdir('/sys/class/thermal')).filter((d) => d.startsWith('thermal_zone')).map((d) => `/sys/class/thermal/${d}/temp`); } catch { thermal = []; }
    return thermal;
  }

  async function sampleSystem() {
    if (sysBusy) return; sysBusy = true;
    try {
      const t = now();
      const [stat, mem, disk, net, load, pc, pi, pm, freq] = await Promise.all([
        read('/proc/stat'), read('/proc/meminfo'), read('/proc/diskstats'), read('/proc/net/dev'), read('/proc/loadavg'),
        read('/proc/pressure/cpu'), read('/proc/pressure/io'), read('/proc/pressure/memory'),
        read('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq'),
      ]);
      const temps = await Promise.all((await thermalZones()).map(read));
      const cur = {
        t, cpus: stat ? parseProcStat(stat) : [], disk: disk ? parseDiskstats(disk) : null, net: net ? parseNetDev(net) : null,
        psi: [pc, pi, pm].map((x) => (x ? parsePressure(x) : null)),
      };
      const v = { ...(mem ? parseMeminfo(mem) : {}) };
      if (load) v.load1 = Number(load.split(' ')[0]);
      if (freq) v.freqMhz = Number(freq) / 1000;
      const tc = temps.map(Number).filter((x) => x > 0);
      if (tc.length) v.tempC = Math.max(...tc) / 1000;
      if (prev) {
        const dt = (t - prev.t) / 1000;
        const pct = (a, b) => { const dT = a.total - b.total; return dT > 0 ? (1 - (a.idle - b.idle) / dT) * 100 : null; };
        if (cur.cpus[0] && prev.cpus[0]) {
          v.cpu = pct(cur.cpus[0], prev.cpus[0]); v.cpuMax = v.cpu;
          const dT = cur.cpus[0].total - prev.cpus[0].total;
          v.iowait = dT > 0 ? (cur.cpus[0].iowait - prev.cpus[0].iowait) / dT * 100 : null;
          let cmax = null;
          for (let i = 1; i < cur.cpus.length; i++) if (prev.cpus[i]) { const p = pct(cur.cpus[i], prev.cpus[i]); if (p != null) cmax = Math.max(cmax ?? 0, p); }
          v.cpuCoreMax = cmax;
        }
        if (cur.disk && prev.disk && dt > 0) {
          v.diskReadKBs = (cur.disk.rdSectors - prev.disk.rdSectors) * 512 / 1024 / dt;
          v.diskWriteKBs = (cur.disk.wrSectors - prev.disk.wrSectors) * 512 / 1024 / dt;
          v.diskBusyPct = Math.min(100, (cur.disk.busyMs - prev.disk.busyMs) / (dt * 10));
        }
        if (cur.net && prev.net && dt > 0) {
          v.netRxKbps = (cur.net.rx - prev.net.rx) * 8 / 1000 / dt;
          v.netTxKbps = (cur.net.tx - prev.net.tx) * 8 / 1000 / dt;
          v.netErr = Math.max(0, cur.net.err - prev.net.err);
        }
        ['psiCpu', 'psiIo', 'psiMem'].forEach((k, i) => {
          if (cur.psi[i] != null && prev.psi[i] != null && dt > 0) v[k] = Math.min(100, (cur.psi[i] - prev.psi[i]) / (dt * 1e4));
        });
      }
      v.odrCpu = odrCpuNow.odr; v.dabmuxCpu = odrCpuNow.dabmux;
      prev = cur;
      sysFine.push(t, v); sysDown.add(t, v);
      // Raspberry Pi firmware flags, every 10 s (file absent elsewhere: checked once)
      if (throttlePath === undefined) throttlePath = fs.existsSync('/sys/devices/platform/soc/soc:firmware/get_throttled') ? '/sys/devices/platform/soc/soc:firmware/get_throttled' : null;
      if (throttlePath && t - throttleAt >= 10000) {
        throttleAt = t;
        const raw = await read(throttlePath);
        const flags = raw ? parseInt(raw, 16) & 0xf : 0;
        if (flags && flags !== lastThrottle) pushEvent({ t, kind: 'throttle', text: `Raspberry Pi: ${throttleText(flags)}` });
        lastThrottle = flags;
      }
    } catch { /* diagnostics never throw */ } finally { sysBusy = false; }
  }

  async function sampleRadios() {
    if (radioBusy) return; radioBusy = true;
    try {
      const t = now();
      // CPU of the ODR processes (known PIDs only, never a scan of /proc)
      const pids = getPids() || [];
      const ticks = await Promise.all(pids.map(({ pid }) => read(`/proc/${pid}/stat`)));
      const nextPid = new Map();
      let odr = 0, dab = null; const perSvc = new Map();
      pids.forEach(({ key, pid }, i) => {
        if (!ticks[i]) return;
        const tk = parsePidStat(ticks[i]);
        nextPid.set(pid, { tk, t });
        const p = prevPid.get(pid);
        if (!p || t <= p.t) return;
        const pc = (tk - p.tk) / CLK_TCK / ((t - p.t) / 1000) * 100 / NCPU;   // % of all cores, as the total CPU
        odr += pc;
        if (key === 'mux:odr-dabmux') dab = pc;
        const m = key.match(/^svc:([^:]+):/);
        if (m) perSvc.set(m[1], (perSvc.get(m[1]) || 0) + pc);
      });
      prevPid = nextPid;
      odrCpuNow = { odr: prevPid.size ? odr : null, dabmux: dab, perSvc };

      const mux = await getMux();
      if (!mux?.running || !mux.inputs) return;
      const svcs = getServices() || [];
      for (const s of svcs) {
        const inp = mux.inputs[s.id];
        if (!inp) continue;
        let r = radios.get(s.id);
        if (!r) {
          if (radios.size >= MAX_RADIOS) { const oldest = [...radios.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0]; radios.delete(oldest[0]); }
          const coarse = new Ring(Object.keys(RADIO_METRICS), COARSE);
          r = { fine: new Ring(Object.keys(RADIO_METRICS), FINE_RADIO), coarse, down: new Downsampler(RADIO_METRICS, coarse), lastU: null, lastO: null };
          radios.set(s.id, r);
        }
        const u = Number(inp.underruns), o = Number(inp.overruns);
        // counters are cumulative since the input started; a counter going back = dabmux restarted.
        // First STARTUP_IGNORE_MS of an input (start-up prebuffering, as the underrun log) not counted.
        if (!r.firstSeen || t - r.lastSeen > 10000 || (Number.isFinite(u) && r.lastU != null && u < r.lastU)) r.firstSeen = t;
        r.name = s.name; r.kbps = s.kbps; r.lastSeen = t;
        const warm = t - r.firstSeen >= STARTUP_IGNORE_MS;
        let du = Number.isFinite(u) && r.lastU != null && u >= r.lastU ? u - r.lastU : 0;
        let dov = Number.isFinite(o) && r.lastO != null && o >= r.lastO ? o - r.lastO : 0;
        if (!warm) du = dov = 0;
        r.lastU = Number.isFinite(u) ? u : null; r.lastO = Number.isFinite(o) ? o : null;
        if (du > 0) pushEvent({ t, kind: 'underrun', svc: s.id, n: du });
        if (dov > 0) pushEvent({ t, kind: 'overrun', svc: s.id, n: dov });
        const peaks = [inp.peakLeft, inp.peakRight].map(Number).filter(Number.isFinite);
        const v = {
          minFillMs: fillMs(Number(inp.minFill), s.kbps), maxFillMs: fillMs(Number(inp.maxFill), s.kbps),
          underruns: du, overruns: dov, state: STATE_CODE[inp.state] ?? NaN,
          peakDb: peaks.length ? Math.max(...peaks) : NaN, encCpu: perSvc.get(s.id), warm: warm ? 1 : 0,
        };
        r.fine.push(t, v); r.down.add(t, v);
      }
    } catch { /* diagnostics never throw */ } finally { radioBusy = false; }
  }

  return {
    start() {
      if (sysTimer) return;
      sysTimer = setInterval(sampleSystem, 1000); sysTimer.unref?.();
      radioTimer = setInterval(sampleRadios, 2000); radioTimer.unref?.();
    },
    stop() { clearInterval(sysTimer); clearInterval(radioTimer); sysTimer = radioTimer = null; },
    onLog(e) {
      try {
        const ev = classifyLogEvent(e);
        if (ev) pushEvent({ t: Date.parse(e.timestamp) || now(), ...ev, text: String(ev.text).slice(0, 300) });
      } catch { /* never affects logging */ }
    },
    addEvent(e) { pushEvent({ t: now(), ...e }); },
    // range: '1h' (full rate) or '24h' (30 s); since: only newer samples (incremental refresh)
    snapshot({ range = '1h', svc = null, since = 0 } = {}) {
      const coarse = range === '24h';
      const from = Math.max(since || 0, now() - (coarse ? 24 * 3600000 : 3600000));
      const sys = (coarse ? sysCoarse : sysFine).slice(from);
      const list = [...radios.entries()].map(([id, r]) => ({ id, name: r.name }));
      const evs = events.filter((e) => e.t >= now() - (coarse ? 24 * 3600000 : 3600000));
      const out = { now: now(), range, sys, radios: list, events: since ? evs.filter((e) => e.t > since) : evs };
      const r = svc && radios.get(svc);
      if (r) {
        out.radio = { id: svc, name: r.name, ...(coarse ? r.coarse : r.fine).slice(from) };
        if (!since) {
          const fine = r.fine.slice(now() - 3600000);
          out.hints = [...radioHints(fine, evs, { svcId: svc, others: evs }), ...systemHints(sysFine.slice(now() - 3600000), evs.filter((e) => e.svc === svc || e.kind === 'throttle'))];
        }
      }
      return out;
    },
    // Whole history for offline analysis (Export button): summary per radio, events, every series.
    // Series are columns ({ t: [epoch ms], metric: [...] }, null = no sample): last hour at full rate, 24 h at 30 s.
    exportData({ iso = (t) => new Date(t).toISOString(), timers = [] } = {}) {
      const t1 = now(), h1 = t1 - 3600000, d1 = t1 - 24 * 3600000;
      const evs = events.filter((e) => e.t >= d1).map((e) => ({ time: iso(e.t), ...e }));
      const sysHour = sysFine.slice(h1), sysDay = sysCoarse.slice(d1);
      const stats = (a) => { const v = a.filter((x) => x != null).sort((x, y) => x - y); return v.length ? { min: v[0], median: v[v.length >> 1], max: v[v.length - 1] } : null; };
      const radiosOut = [...radios.entries()].map(([id, r]) => {
        const fine = r.fine.slice(h1), day = r.coarse.slice(d1);
        const mine = evs.filter((e) => e.svc === id);
        const unders = mine.filter((e) => e.kind === 'underrun');
        const gaps = unders.slice(1).map((e, i) => (e.t - unders[i].t) / 1000);
        return {
          id, name: r.name, kbps: r.kbps,
          summary: {
            underruns: unders.reduce((a, e) => a + e.n, 0), underrunEvents: unders.length,
            overruns: mine.filter((e) => e.kind === 'overrun').reduce((a, e) => a + e.n, 0),
            firstUnderrun: unders[0]?.time ?? null, lastUnderrun: unders[unders.length - 1]?.time ?? null,
            meanGapSec: gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null,
            encoderStops: mine.filter((e) => e.kind === 'crash').length, streamEvents: mine.filter((e) => e.kind === 'stream').length,
            minFillMs24h: stats(day.minFillMs), minFillMsLastHour: stats(fine.minFillMs),
            noDataSecLastHour: fine.state.filter((x, i) => x === 3 && fine.warm[i] === 1).length * 2,   // start-up prebuffering left out
            hintsLastHour: radioHints(fine, evs.filter((e) => e.t >= h1), { svcId: id, others: evs.filter((e) => e.t >= h1) }).map((h) => h.text),
          },
          lastHour: fine, last24h: day,
        };
      });
      return {
        generatedAt: iso(t1),
        about: 'DABcast advanced diagnostics export. Times: epoch ms (UTC) in series, local time in "time". Underruns / overruns = rises of the odr-dabmux counters, read every 2 s (first 60 s of each input ignored: start-up prebuffering). Fill in ms of audio (bytes x 8 / kbps). state: 0 streaming, 1 unstable, 2 silence, 3 no data. CPU in % of all cores. Hints are correlations, not proven causes. History kept in memory since DABcast started (max 24 h).',
        system: {
          summary: {
            cpuLastHour: stats(sysHour.cpu), busiestCoreLastHour: stats(sysHour.cpuCoreMax), tempC24h: stats(sysDay.tempC),
            diskBusyPct24h: stats(sysDay.diskBusyPct), piFlagEvents: evs.filter((e) => e.kind === 'throttle').length,
            hintsLastHour: systemHints(sysHour, evs.filter((e) => e.t >= h1)).map((h) => h.text),
          },
          lastHour: sysHour, last24h: sysDay,
        },
        radios: radiosOut,
        events: evs,
        linuxTimers: timers.map((x) => ({ time: iso(x.t), t: x.t, unit: x.unit })),
      };
    },
    // Linux timers that ran in the last 24 h (systemctl list-timers, read once per call, cached 5 min)
    timers: (() => {
      let cache = { at: 0, v: [] };
      return () => new Promise((resolve) => {
        if (now() - cache.at < 300000) return resolve(cache.v);
        execFile('systemctl', ['list-timers', '--all', '--no-pager', '--no-legend'], { timeout: 5000, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
          const v = err ? [] : parseTimers(stdout, now());
          cache = { at: now(), v };
          resolve(v);
        });
      });
    })(),
    _rings: { sysFine, sysCoarse, radios, events },
    _sample: { system: sampleSystem, radios: sampleRadios },   // tests
  };
}

// `systemctl list-timers --all --no-legend` (LC_ALL=C) → [{ t, unit }] of the last runs in 24 h
export function parseTimers(text, nowMs) {
  const out = [];
  const date = /(?:\w{3} )?(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?: (\S+))?/g;
  for (const line of String(text).split('\n')) {
    const unit = (line.match(/(\S+\.timer)/) || [])[1];
    if (!unit) continue;
    const dates = [...line.matchAll(date)];
    if (dates.length < 2) continue;   // NEXT and LAST; LAST is the second date
    const last = dates[1];
    const t = Date.parse(last[1].replace(' ', 'T'));
    if (Number.isFinite(t) && t <= nowMs && nowMs - t <= 24 * 3600000) out.push({ t, unit: unit.replace(/\.timer$/, '') });
  }
  return out;
}
