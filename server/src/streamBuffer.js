// Anti-dropout buffer for web stream inputs (service setting input.dropoutBufferSec, 0 / absent = off).
//
// When on, odr-audioenc no longer reads the stream itself: ffmpeg reads it (HTTP / Icecast / HLS, with its own
// reconnection), its PCM is kept in RAM (192 kB per second of buffer at 48 kHz stereo) and written at the
// real-time pace of the system clock into a FIFO that odr-audioenc reads (`-i <fifo> -f raw`). A drop of a few
// seconds of the source is played from the buffer while ffmpeg reconnects: the listener hears a small jump in
// the programme (first 150 ms after the reconnection dropped, 30 ms fades) instead of silence, and the service stays on its main stream.
//
// - Refill / clock drift: the buffer is read up to 0.5 % slower or faster than real time (32-tap windowed-sinc
//   resampler, pitch change ≤ 9 cents: inaudible) to bring its level back to the target. Within ±0.25 s of the
//   target the audio passes through untouched.
// - Empty buffer with the source still down: the FIFO is closed → odr-audioenc reads EOF and exits → the
//   watchdog counts a crash as today (backup stream, restart…). Same when no audio comes within START_TIMEOUT_MS.
// - ICY title (Stream (ICY) metadata mode): read from ffmpeg's messages and written to the service's .mta file
//   when the audio it belongs to leaves the buffer (the DLS keeps in step with the sound).
// - Everything runs in ONE worker thread for all services (its own event loop: the pace of the audio never
//   depends on the main thread); ffmpeg = one process per buffered service.
//
// bufferCore() holds the pure parts (also unit-tested); it is serialised into the worker with workerMain():
// both must stay self-contained (no imports, no outer variables).
import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const DROPOUT_BUFFER_MAX_SEC = 120;
export const DROPOUT_START_PREFILL_MAX_SEC = 20;   // at mux Start: wait for the buffer, at most 20 s (NoData rule = 30 s)
export const DROPOUT_SWITCH_PREFILL_SEC = 3;       // switch / restart with an empty buffer: back on air quickly

// Seconds of buffer for this service when it plays `uri` (0 = no buffer: odr-audioenc reads the input itself).
// Web streams only (http / https, GStreamer or VLC player, HLS included); a sound card / AES67 main source
// gets it on its web backup.
export function dropoutBufferSec(svc, uri) {
  const sec = Math.round(Number(svc?.input?.dropoutBufferSec) || 0);
  if (sec <= 0) return 0;
  if (!/^https?:\/\//i.test(String(uri || ''))) return 0;
  const mode = String(svc?.input?.mode || '').toUpperCase();
  if (mode === 'ZMQ' || mode === 'EDI') return 0;
  return Math.min(DROPOUT_BUFFER_MAX_SEC, Math.max(2, sec));
}

export function bufferCore() {
  const SINC_TAPS = 32;          // even: taps at k = -15 … +16 around the read position
  const SINC_PHASES = 256;
  const MAX_SPEED = 0.005;       // ±0.5 %
  const REFILL_SPEED = 0.015;    // below half the target: read up to 1.5 % slower (refills ~3× faster)
                                 // above target + max(2 s, target / 4): up to 1.5 % faster (drains ~3× faster)
  const DEADBAND_SEC = 0.25;
  const GAIN_PER_SEC = 0.002;    // 2.5 s from the target → full ±0.5 %
  const SLEW_PER_SEC = 0.0005;   // speed changes by 0.05 % per second at most (no audible wobble)

  function besselI0(x) {
    let sum = 1; let term = 1;
    for (let k = 1; k < 30; k++) { term *= (x / (2 * k)) ** 2; sum += term; }
    return sum;
  }
  // table[phase * TAPS + j] = h(j - 15 - phase / PHASES), each phase normalised to a DC gain of 1
  function makeSincTable(cutoff = 0.45, beta = 8.6) {
    const t = new Float32Array(SINC_PHASES * SINC_TAPS);
    const half = SINC_TAPS / 2;
    const i0b = besselI0(beta);
    for (let p = 0; p < SINC_PHASES; p++) {
      const frac = p / SINC_PHASES;
      let sum = 0;
      for (let j = 0; j < SINC_TAPS; j++) {
        const x = j - (half - 1) - frac;            // distance to the read position
        const s = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
        const r = x / half;
        const w = Math.abs(r) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / i0b;
        t[p * SINC_TAPS + j] = s * w;
        sum += s * w;
      }
      for (let j = 0; j < SINC_TAPS; j++) t[p * SINC_TAPS + j] /= sum;
    }
    return t;
  }

  // Interleaved 16-bit PCM ring. head / tail = absolute frame counts (written / read position); HIST frames
  // before tail are kept for the resampler. push() drops the oldest audio when full (returns frames dropped).
  const HIST = SINC_TAPS / 2;
  class Ring {
    constructor(frames, ch) {
      this.cap = Math.max(frames + HIST + 1, 1024);
      this.ch = ch;
      this.data = new Int16Array(this.cap * ch);
      this.head = 0;
      this.tail = 0;
    }
    get level() { return this.head - this.tail; }
    push(samples) {   // Int16Array, interleaved, whole frames
      const ch = this.ch;
      const n = Math.floor(samples.length / ch);
      let dropped = 0;
      const room = this.cap - HIST - 1 - this.level;
      if (n > room) { dropped = Math.min(n - room, this.level); this.tail += dropped; }
      let src = 0;
      if (n > this.cap - HIST - 1) src = (n - (this.cap - HIST - 1)) * ch;   // chunk larger than the ring: keep its end
      let f = this.head + src / ch;
      while (src < n * ch) {
        const pos = (f % this.cap) * ch;
        const len = Math.min(n * ch - src, (this.cap - (f % this.cap)) * ch);
        this.data.set(samples.subarray(src, src + len), pos);
        src += len; f += len / ch;
      }
      this.head += n;
      if (this.head - this.tail > this.cap - HIST - 1) this.tail = this.head - (this.cap - HIST - 1);
      return dropped;
    }
    // gain ramp over frames [from, to) (absolute), g0 → g1; frames already read are left alone
    ramp(from, to, g0, g1) {
      const ch = this.ch;
      const a = Math.max(from, this.tail);
      const len = to - from;
      for (let f = a; f < to && f < this.head; f++) {
        const g = g0 + (g1 - g0) * ((f - from) / len);
        const pos = (f % this.cap) * ch;
        for (let c = 0; c < ch; c++) this.data[pos + c] = Math.round(this.data[pos + c] * g);
      }
    }
  }

  // Reads `frames` output frames from the ring into out (Int16Array, interleaved) at speed `speed` (1 = real
  // time). st = { frac } (read position = ring.tail + frac). Returns the frames written (fewer when the ring
  // runs out). speed 1 with frac 0 = samples copied untouched.
  function render(ring, out, frames, speed, st, table) {
    const ch = ring.ch; const cap = ring.cap; const d = ring.data;
    let o = 0;
    for (; o < frames; o++) {
      if (st.frac === 0 && speed === 1) {
        if (ring.level < 1) break;
        const pos = (ring.tail % cap) * ch;
        for (let c = 0; c < ch; c++) out[o * ch + c] = d[pos + c];
        ring.tail += 1;
        continue;
      }
      if (ring.level < HIST + 1) break;
      const p = Math.min(SINC_PHASES - 1, Math.round(st.frac * SINC_PHASES));
      const tb = p * SINC_TAPS;
      const start = (((ring.tail - (HIST - 1)) % cap) + cap) % cap;
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        let f = start;
        for (let j = 0; j < SINC_TAPS; j++) {
          acc += d[f * ch + c] * table[tb + j];
          f++; if (f === cap) f = 0;
        }
        out[o * ch + c] = acc > 32767 ? 32767 : acc < -32768 ? -32768 : Math.round(acc);
      }
      st.frac += speed;
      const adv = Math.floor(st.frac);
      ring.tail += adv;
      st.frac -= adv;
      if (st.frac < 1e-6) st.frac = 0;   // back on a sample: pass-through again
    }
    return o;
  }

  // Next speed offset e (speed = 1 + e) from the averaged level (s) and the target (s), dt = seconds since the
  // last call. frac ≠ 0 inside the dead band: tiny positive speed until the read position is back on a sample.
  function nextSpeed(e, levelAvg, target, dt, frac) {
    const err = levelAvg - target;
    const slowest = levelAvg < target / 2 ? REFILL_SPEED : MAX_SPEED;
    const fastest = err > Math.max(2, target / 4) ? REFILL_SPEED : MAX_SPEED;
    let want = Math.abs(err) < DEADBAND_SEC ? 0 : Math.max(-slowest, Math.min(fastest, GAIN_PER_SEC * err));
    const step = SLEW_PER_SEC * dt;
    let next = e + Math.max(-step, Math.min(step, want - e));
    if (Math.abs(next) < 1e-7) next = 0;
    if (next === 0 && frac !== 0) next = 2e-4;
    return next;
  }

  // ffmpeg message lines (loglevel verbose): ICY title, reconnection
  function parseFfmpegLine(lineBuf) {
    const text = lineBuf.toString('latin1');   // 1 byte = 1 character: indexes are byte offsets
    const ICY = 'Metadata update for StreamTitle: ';
    const t = text.indexOf(ICY);
    if (t >= 0) {
      const raw = lineBuf.subarray(t + ICY.length);
      return { title: decodeText(raw).replace(/\s+$/, '') };
    }
    const r = /Will reconnect at \d+ in \d+ second\(s\)(?:, error=(.*))?/.exec(text);
    if (r) return { reconnect: (r[1] || '').trim() };
    const lv = /\[(fatal|error)\]\s*(.*)$/.exec(text);   // -loglevel level+…: '[http @ 0x…] [error] Server returned 404…'
    if (lv && lv[2].trim()) return { error: lv[2].trim().slice(0, 200) };
    return null;
  }
  // stream titles: UTF-8 when the bytes are valid UTF-8, else Latin-1 (old Shoutcast servers)
  function decodeText(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return buf.toString('latin1'); }
  }

  return { SINC_TAPS, HIST, MAX_SPEED, REFILL_SPEED, Ring, render, nextSpeed, makeSincTable, parseFfmpegLine, decodeText };
}

// ── Worker ────────────────────────────────────────────────────────────────────────────────────────────────
function workerMain(core) {
  const { parentPort } = process.getBuiltinModule('node:worker_threads');
  const { spawn } = process.getBuiltinModule('node:child_process');
  const fs = process.getBuiltinModule('node:fs');
  const { performance } = process.getBuiltinModule('node:perf_hooks');
  const { Ring, render, nextSpeed, makeSincTable, parseFfmpegLine } = core();
  const table = makeSincTable();

  const TICK_MS = 10;
  const AHEAD_MS = 60;             // written ahead of real time (odr-audioenc and odr-dabmux absorb it)
  const LATE_RESYNC_MS = 500;      // behind by more (pipe blocked, worker paused): no catch-up burst
  const START_TIMEOUT_MS = 12000;  // encoder waiting with no audio yet: given up (watchdog path)
  const DRY_HOLD_MS = 2000;        // after closing the FIFO on empty buffer: no reopen before the encoder saw EOF
  const FADE_MS = 30;
  const SEAM_SKIP_MS = 150;         // after a reconnection: first decoded audio dropped (HE-AAC / SBR start-up swoosh)
  const ORPHAN_MS = 120000;        // no encoder reading for 2 min: the pipeline stops by itself
  const p = new Map();             // id -> pipeline

  const post = (m) => parentPort.postMessage(m);
  const log = (pl, level, text) => post({ type: 'log', id: pl.id, level, text });
  const sec1 = (frames, rate) => Math.round(frames / rate * 10) / 10;

  function ffArgs(pl) {
    const hls = (() => { try { return /\.m3u8$/i.test(new URL(pl.uri).pathname); } catch { return false; } })();
    // level+verbose: '[warning]' / '[error]' before each message, ICY titles are 'verbose' messages.
    // Small probe (Icecast / Shoutcast): joined mid-stream, an MP3 scores low and ffmpeg read 128 kB (~6 s at
    // 128 kbps) before its first audio at every reconnection; 16 / 32 kB: first audio in ~50 ms (measured).
    return ['-nostdin', '-hide_banner', '-nostats', '-loglevel', 'level+verbose',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1',
      // HLS: a data track in the segments kept ffmpeg probing for minutes (same value as HLS_PROBE_BYTES, commandBuilder)
      ...(hls ? ['-probesize', '100000'] : ['-reconnect_at_eof', '1',   // HLS: every segment ends with EOF
        '-probesize', '32768', '-formatprobesize', '16384', '-analyzeduration', '1000000']),
      '-reconnect_delay_max', '2', '-rw_timeout', '6000000',
      '-i', pl.uri, '-vn', '-ac', String(pl.ch), '-ar', String(pl.rate), '-f', 's16le', '-'];
  }

  function startReader(pl) {
    if (pl.stopped) return;
    let child;
    try {
      child = spawn(pl.ffmpeg, ffArgs(pl), { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      log(pl, 'ERROR', `anti-dropout buffer: cannot start ffmpeg (${e.message})`);
      scheduleRestart(pl);
      return;
    }
    pl.child = child;
    pl.readerStartMs = performance.now();
    pl.seamPending = pl.everData;   // new connection: audio continuity lost (fade at the seam)
    let rest = Buffer.alloc(0);
    let errBuf = Buffer.alloc(0);
    child.stdout.on('data', (b) => {
      if (pl.child !== child) return;
      const now = performance.now();
      if (pl.stallUntil && now < pl.stallUntil) { pl.lastDataMs = pl.lastDataMs || now; return; }   // test: data discarded
      if (pl.stallUntil) { pl.stallUntil = 0; pl.seamPending = true; pl.injected = true; }
      let buf = rest.length ? Buffer.concat([rest, b]) : b;
      const fb = 2 * pl.ch;
      const whole = buf.length - (buf.length % fb);
      rest = buf.subarray(whole);
      if (!whole) return;
      const samples = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + whole));
      onAudio(pl, samples, now);
    });
    child.stderr.on('data', (b) => {
      errBuf = errBuf.length ? Buffer.concat([errBuf, b]) : b;
      let i;
      while ((i = errBuf.findIndex((x) => x === 10 || x === 13)) >= 0) {
        const line = errBuf.subarray(0, i);
        errBuf = errBuf.subarray(i + 1);
        if (line.length) onFfmpegLine(pl, line);
      }
      if (errBuf.length > 8192) errBuf = Buffer.alloc(0);
    });
    child.on('error', (e) => {
      pl.lastError = e.message;
      // never started (ffmpeg missing, fork refused): Node emits 'error' and 'close' but no 'exit' —
      // without this the reader was never started again and the service stayed silent
      if (child.pid !== undefined || pl.child !== child) return;
      pl.child = null;
      if (pl.stopped) return;
      pl.readerExits++;
      const nowMs = Date.now();
      if (nowMs - (pl.lastSpawnErrLog || 0) > 60000) {
        pl.lastSpawnErrLog = nowMs;
        log(pl, 'ERROR', `anti-dropout buffer: cannot start ${pl.ffmpeg} (${e.code || e.message}) — retrying`);
      }
      scheduleRestart(pl);
    });
    child.on('exit', (code, signal) => {
      if (pl.child !== child) return;
      pl.child = null;
      if (pl.stopped) return;
      pl.readerExits++;
      const ranMs = performance.now() - pl.readerStartMs;
      if (ranMs > 30000) pl.backoffMs = 0;
      const why = pl.killedForTest ? 'test cut' : `${signal || `exit ${code}`}${pl.lastError ? ` — ${pl.lastError}` : ''}`;
      pl.killedForTest = false;
      const left = sec1(pl.ring.level, pl.rate);
      log(pl, 'INFO', `stream reader stopped (${why}), reconnecting — ${left} s of audio left in the anti-dropout buffer`);
      scheduleRestart(pl);
    });
  }
  function scheduleRestart(pl) {
    if (pl.stopped) return;
    pl.backoffMs = Math.min(5000, pl.backoffMs ? pl.backoffMs * 2 : 300);   // 0.3, 0.6, 1.2 … 5 s
    clearTimeout(pl.restartTimer);
    pl.restartTimer = setTimeout(() => startReader(pl), pl.backoffMs);
  }

  function onFfmpegLine(pl, line) {
    const r = parseFfmpegLine(line);
    if (!r) return;
    if (r.title != null) {
      if (r.title !== pl.lastTitleIn) {
        pl.lastTitleIn = r.title;
        pl.titles.push({ frame: pl.ring.head, text: r.title });
        if (pl.titles.length > 50) pl.titles.shift();
      }
    } else if (r.reconnect != null) {
      pl.seamPending = true;
      pl.reconnects++;
      pl.reconnectReason = r.reconnect;
    } else if (r.error) {
      pl.lastError = r.error;
    }
  }

  function onAudio(pl, samples, now) {
    const gapMs = pl.lastDataMs ? now - pl.lastDataMs : 0;
    pl.lastDataMs = now;
    if (!pl.everData) { pl.everData = true; pl.seamPending = false; }
    if (pl.seamPending) {
      pl.seamPending = false;
      const seam = pl.ring.head;
      const fade = Math.round(pl.rate * FADE_MS / 1000);
      pl.ring.ramp(seam - fade, seam, 1, 0);
      pl.fadeIn = fade;
      pl.skipIn = Math.round(pl.rate * SEAM_SKIP_MS / 1000);
      pl.gaps++;
      const left = sec1(pl.ring.level, pl.rate);
      const what = pl.injected ? 'test cut' : pl.reconnectReason ? `reconnected (${pl.reconnectReason})` : 'reconnected';
      pl.injected = false; pl.reconnectReason = '';
      pl.lastGap = { sec: Math.round(gapMs / 100) / 10, atMs: Date.now(), covered: !pl.wentDry };
      pl.wentDry = false;
      log(pl, pl.lastGap.covered ? 'INFO' : 'WARN', pl.lastGap.covered   // covered = nothing lost on air: no alert
        ? `stream ${what} after ${pl.lastGap.sec} s without audio — covered by the anti-dropout buffer (${left} s left)`
        : `stream ${what} after ${pl.lastGap.sec} s without audio — the anti-dropout buffer was empty`);
    } else if (gapMs > 5000 && !pl.hls && pl.state === 'playing') {
      log(pl, 'INFO', `stream paused ${Math.round(gapMs / 100) / 10} s then resumed — covered by the anti-dropout buffer`);
    }
    if (pl.skipIn > 0) {   // decoder start-up after a reconnection: not played
      const n = Math.min(pl.skipIn, samples.length / pl.ch);
      pl.skipIn -= n;
      samples = samples.subarray(n * pl.ch);
      if (!samples.length) return;
    }
    if (pl.fadeIn > 0) {
      const fade = Math.round(pl.rate * FADE_MS / 1000);
      const n = Math.min(pl.fadeIn, samples.length / pl.ch);
      for (let f = 0; f < n; f++) {
        const g = (fade - pl.fadeIn + f) / fade;
        for (let c = 0; c < pl.ch; c++) samples[f * pl.ch + c] = Math.round(samples[f * pl.ch + c] * g);
      }
      pl.fadeIn -= n;
    }
    const dropped = pl.ring.push(samples);
    if (dropped > 0) {
      pl.titles = pl.titles.filter((t) => t.frame >= pl.ring.tail);
      pl.droppedFrames = (pl.droppedFrames || 0) + dropped;
      const nowMs = Date.now();
      if (pl.droppedFrames >= pl.rate && nowMs - (pl.lastOverflowLog || 0) > 300000 && pl.state === 'playing') {
        pl.lastOverflowLog = nowMs;
        log(pl, 'INFO', `anti-dropout buffer full: ${sec1(pl.droppedFrames, pl.rate)} s of the oldest audio skipped (the stream sent audio faster than real time)`);
        pl.droppedFrames = 0;
      }
    }
  }

  function openFifo(pl) {
    try {
      pl.fd = fs.openSync(pl.fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      pl.readerSinceMs = performance.now();
      pl.pending = null;
      return true;
    } catch (e) {
      if (e.code !== 'ENXIO' && e.code !== 'ENOENT') {
        const nowMs = Date.now();
        if (nowMs - (pl.lastOpenErrLog || 0) > 60000) { pl.lastOpenErrLog = nowMs; log(pl, 'ERROR', `anti-dropout buffer: cannot open ${pl.fifo} (${e.code || e.message})`); }
      }
      return false;
    }
  }
  function closeFifo(pl) {
    if (pl.fd != null) { try { fs.closeSync(pl.fd); } catch { /* closed */ } }
    pl.fd = null;
    pl.pending = null;
  }
  function writeOut(pl, buf) {   // false = reader gone
    let off = 0;
    while (off < buf.length) {
      try {
        off += fs.writeSync(pl.fd, buf, off, buf.length - off);
      } catch (e) {
        if (e.code === 'EAGAIN') { pl.pending = buf.subarray(off); return true; }
        return false;   // EPIPE: the encoder stopped
      }
    }
    pl.pending = null;
    return true;
  }

  function emitTitles(pl) {
    while (pl.titles.length && pl.titles[0].frame <= pl.ring.tail) {
      const t = pl.titles.shift();
      if (t.text === pl.lastTitleOut) continue;
      pl.lastTitleOut = t.text;
      if (!pl.mtaPath) continue;
      try {
        const tmp = `${pl.mtaPath}.tmp`;
        fs.writeFileSync(tmp, t.text);
        fs.renameSync(tmp, pl.mtaPath);
      } catch { /* metadata only */ }
    }
  }

  function tick() {
    const now = performance.now();
    for (const pl of p.values()) {
      const lvl = pl.ring.level / pl.rate;
      pl.levelAvg = pl.levelAvg == null ? lvl : pl.levelAvg + (lvl - pl.levelAvg) * Math.min(1, TICK_MS / 4000);
      if (pl.fd == null) {
        if (now < pl.dryHoldUntil) continue;
        if (!openFifo(pl)) {
          if (!pl.noReaderSince) pl.noReaderSince = now;
          if (now - pl.noReaderSince > ORPHAN_MS) { stopPipeline(pl.id, 'no encoder reading it'); }
          continue;
        }
        pl.noReaderSince = 0;
        pl.state = 'waiting';
      }
      if (pl.state === 'waiting') {
        const need = pl.wasPlaying ? Math.min(pl.prefill, 3) : pl.prefill;
        if (lvl >= need) {
          pl.state = 'playing'; pl.wasPlaying = true;
          pl.playT0 = now; pl.framesOut = 0; pl.levelAvg = lvl;
        } else if (now - pl.readerSinceMs > START_TIMEOUT_MS && now - (pl.lastDataMs || 0) > START_TIMEOUT_MS) {
          log(pl, 'WARN', `anti-dropout buffer: no audio from the stream for ${START_TIMEOUT_MS / 1000} s${pl.lastError ? ` (${pl.lastError})` : ''} — encoder stopped`);
          closeFifo(pl); pl.state = 'dry'; pl.dryHoldUntil = now + DRY_HOLD_MS;
          continue;
        } else {
          continue;
        }
      }
      if (pl.state === 'dry') { pl.state = 'waiting'; continue; }
      // playing: pending bytes first, then the frames due by the system clock
      if (pl.pending) { if (!writeOut(pl, pl.pending)) { closeFifo(pl); pl.state = 'waiting'; continue; } if (pl.pending) continue; }
      let due = Math.floor((now - pl.playT0 + AHEAD_MS) * pl.rate / 1000) - pl.framesOut;
      if (due > pl.rate * LATE_RESYNC_MS / 1000) {
        pl.playT0 = now - (pl.framesOut * 1000 / pl.rate) + AHEAD_MS;   // late: restart the clock, no burst
        due = 0;
      }
      if (due <= 0) continue;
      const dt = (now - (pl.lastCtlMs || now)) / 1000;
      pl.lastCtlMs = now;
      pl.speedE = nextSpeed(pl.speedE, pl.levelAvg, pl.target, dt, pl.st.frac);
      const out = new Int16Array(due * pl.ch);
      const got = render(pl.ring, out, due, 1 + pl.speedE, pl.st, table);
      if (got > 0) {
        pl.framesOut += got;
        if (!writeOut(pl, Buffer.from(out.buffer, 0, got * pl.ch * 2))) { closeFifo(pl); pl.state = 'waiting'; continue; }
        emitTitles(pl);
      }
      if (got < due) {
        // buffer empty: the encoder must notice (EOF) so the watchdog can act (backup, restart)
        log(pl, 'WARN', `anti-dropout buffer empty — the stream is still down${pl.lastError ? ` (${pl.lastError})` : ''}: encoder stopped (usual backup / restart)`);
        closeFifo(pl);
        pl.state = 'dry';
        pl.wentDry = true;
        pl.dryHoldUntil = now + DRY_HOLD_MS;
        pl.st.frac = 0; pl.speedE = 0;
      }
    }
  }

  function stopPipeline(id, why) {
    const pl = p.get(id);
    if (!pl) return;
    pl.stopped = true;
    clearTimeout(pl.restartTimer);
    if (pl.child) { try { pl.child.kill('SIGKILL'); } catch { /* gone */ } pl.child = null; }
    closeFifo(pl);
    p.delete(id);
    if (why) log(pl, 'INFO', `anti-dropout buffer stopped (${why})`);
    post({ type: 'status', id, status: null });
  }

  function startPipeline(m) {
    const cur = p.get(m.id);
    if (cur && cur.uri === m.uri && cur.rate === m.rate && cur.ch === m.ch && cur.fifo === m.fifo) {
      cur.target = m.sec; cur.mtaPath = m.mtaPath; cur.prefill = Math.min(m.prefill, m.sec);
      return;   // same stream: the audio buffered so far is kept (encoder restart, gain change…)
    }
    if (cur) stopPipeline(m.id);
    const maxSec = m.sec + Math.max(5, m.sec / 2) + 1;
    const pl = {
      id: m.id, uri: m.uri, fifo: m.fifo, mtaPath: m.mtaPath, ffmpeg: m.ffmpeg || 'ffmpeg',
      rate: m.rate, ch: m.ch, target: m.sec, prefill: Math.min(m.prefill, m.sec),
      hls: (() => { try { return /\.m3u8$/i.test(new URL(m.uri).pathname); } catch { return false; } })(),
      ring: new Ring(Math.ceil(maxSec * m.rate), m.ch), st: { frac: 0 }, speedE: 0, levelAvg: null,
      titles: [], lastTitleIn: null, lastTitleOut: null,
      fd: null, pending: null, state: 'waiting', wasPlaying: false, dryHoldUntil: 0,
      child: null, backoffMs: 0, readerExits: 0, reconnects: 0, gaps: 0, lastGap: null, everData: false,
      lastDataMs: 0, lastError: '', stopped: false, fadeIn: 0, skipIn: 0, startedMs: Date.now(),
    };
    p.set(m.id, pl);
    log(pl, 'INFO', `anti-dropout buffer ${m.sec} s on ${m.uri} (audio on air after ${pl.prefill} s)`);
    startReader(pl);
  }

  setInterval(tick, TICK_MS);
  setInterval(() => {
    const nowP = performance.now();
    for (const pl of p.values()) {
      post({ type: 'status', id: pl.id, status: {
        state: pl.state,
        levelSec: Math.round(pl.ring.level / pl.rate * 10) / 10,
        targetSec: pl.target,
        speedPct: Math.round(pl.speedE * 10000) / 100,
        inputOk: Boolean(pl.child && pl.lastDataMs && nowP - pl.lastDataMs < (pl.hls ? 15000 : 3000)),
        reconnects: pl.reconnects + pl.readerExits,
        gaps: pl.gaps,
        lastGap: pl.lastGap,
        sinceMs: pl.startedMs,
      } });
    }
  }, 1000);

  parentPort.on('message', (m) => {
    try {
      if (m.type === 'start') startPipeline(m);
      else if (m.type === 'stop') stopPipeline(m.id, m.why);
      else if (m.type === 'stopAll') for (const id of [...p.keys()]) stopPipeline(id, m.why);
      else if (m.type === 'test') {
        const pl = p.get(m.id);
        if (!pl) return;
        if (m.kind === 'drop' && pl.child) { pl.killedForTest = true; pl.everData = true; try { pl.child.kill('SIGKILL'); } catch { /* gone */ } }
        else { pl.stallUntil = performance.now() + m.sec * 1000; log(pl, 'INFO', `test: ${m.sec} s of the stream discarded (simulated drop)`); }
      }
    } catch (e) {
      post({ type: 'log', id: m.id || '', level: 'ERROR', text: `anti-dropout buffer: ${e.message}` });
    }
  });
}

// ── Main-thread side ──────────────────────────────────────────────────────────────────────────────────────
export class StreamBufferManager {
  constructor({ logger, ffmpegBin = 'ffmpeg', onStatus } = {}) {
    this.logger = logger;
    this.ffmpegBin = ffmpegBin;
    this.onStatus = onStatus || null;
    this.worker = null;
    this.active = new Map();   // id -> last start message (what the worker plays)
    this.status = new Map();   // id -> last status from the worker
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    const code = `${bufferCore.toString()}\n(${workerMain.toString()})(bufferCore);`;
    const w = new Worker(code, { eval: true });
    w.on('message', (m) => this._onMessage(m));
    w.on('error', (e) => this.logger?.line('mux', `anti-dropout buffer worker failed: ${e?.message || e}`, 'ERROR'));
    w.on('exit', () => {
      if (this.worker !== w) return;
      this.worker = null;
      for (const id of this.status.keys()) this._setStatus(id, null);
      this.active.clear();
    });
    w.unref();
    this.worker = w;
    return w;
  }

  _onMessage(m) {
    if (m.type === 'log') this.logger?.line(m.id ? `svc:${m.id}` : 'mux', m.text, m.level || 'INFO');
    else if (m.type === 'status') this._setStatus(m.id, m.status);
  }
  _setStatus(id, st) {
    if (st) this.status.set(id, st); else this.status.delete(id);
    try { this.onStatus?.(id, st); } catch { /* display only */ }
  }

  // Before odr-audioenc starts on `uri`: returns the FIFO odr-audioenc must read, or null (no buffer for this
  // input: any buffer of the service is stopped). prefillSec = audio buffered before it goes on air.
  prepare(svc, uri, { fifoPath, mtaPath, prefillSec }) {
    const sec = dropoutBufferSec(svc, uri);
    if (!sec) { this.stop(svc.id); return null; }
    if (!fs.existsSync(fifoPath)) execFileSync('mkfifo', [fifoPath]);   // synchronous, as the PAD FIFO
    const msg = { type: 'start', id: svc.id, uri, fifo: fifoPath, mtaPath, sec,
      prefill: Math.max(0.5, Number(prefillSec) || 0), rate: Number(svc.audio?.sampleRateHz) || 48000,
      ch: Number(svc.audio?.channels) || 2, ffmpeg: this.ffmpegBin };
    this._ensureWorker().postMessage(msg);
    this.active.set(svc.id, msg);
    return fifoPath;
  }

  stop(id, why = '') {
    if (!this.active.has(id)) return;
    this.active.delete(id);
    this.worker?.postMessage({ type: 'stop', id, why });
  }

  stopAll(why = '') {
    if (!this.active.size) return;
    this.active.clear();
    this.worker?.postMessage({ type: 'stopAll', why });
  }

  // Simulated drop for tests on air: 'stall' = N s of the stream discarded, 'drop' = connection cut (reconnect)
  test(id, kind, sec) {
    if (!this.active.has(id) || !this.worker) return false;
    this.worker.postMessage({ type: 'test', id, kind: kind === 'drop' ? 'drop' : 'stall', sec: Math.max(1, Math.min(120, Number(sec) || 5)) });
    return true;
  }

  // Audio currently held back (ms): metadata of the URL modes is delayed by as much
  delayMs(id) {
    const st = this.status.get(id);
    return st && this.active.has(id) ? Math.round((st.levelSec || 0) * 1000) : 0;
  }

  isActive(id) { return this.active.has(id); }
}
