// Web player: decodes one service of the running multiplex for listening in the browser.
//
// ETI monitoring output of odr-dabmux (TCP, same source as the Dablin button)
//   → dablin -p (decodes one sub-channel, raw float32 PCM on stdout)
//   → ffmpeg (MP3 encoding)
//   → HTTP response (audio/mpeg)
//
// Read-only for the broadcast chain: it is a client of the monitoring output, like Dablin.
// Processes run only while a browser is listening and are killed when it disconnects.
// They are NOT ODR chain processes: they are not tracked by processManager / pids.json.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// ffmpeg reads its input from Node (pipe): SIGTERM alone is ignored while it waits for data that will
// never come, so each stopped listen / cancelled measurement left an ffmpeg running. Close its input
// first (EOF: it ends), then SIGTERM, and SIGKILL if it is still there 3 s later.
export function stopFfmpeg(ff) {
  if (!ff) return;
  try { ff.stdin?.destroy(); } catch { /* ignore */ }
  try { ff.kill('SIGTERM'); } catch { /* ignore */ }
  const t = setTimeout(() => { if (ff.exitCode === null && ff.signalCode === null) { try { ff.kill('SIGKILL'); } catch { /* ignore */ } } }, 3000);
  t.unref?.();
}

export const PLAYER_MAX_LISTENERS = 2;
const FORMAT_TIMEOUT_MS = 15000;   // dablin must find the service and report its PCM format

const MAX_CONNECTIONS = 3;   // per listener

// A listener = one page of a browser, whatever its number of connections: an iPhone opens two for one listen
// and used to take both places. The key of a stream is "<page>-<listen>" (app.js); no "-" = the key itself.
const listeners = new Map();   // listener -> Set of its connections { key, close }
export const listenerOf = (key) => String(key || '').split('-')[0];

export function findBin(name) {
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

export function missingPlayerTools() {
  return ['dablin', 'ffmpeg'].filter((b) => !findBin(b));
}

export function playerListeners() { return listeners.size; }

// Write without back-pressure: a slow consumer (paused browser, busy CPU) loses data instead of
// pausing the producer. Used for the mux monitoring socket, which is always read at full speed
// (dablin resyncs on the next ETI frame).
const MAX_QUEUED = 1 << 20;
function feed(stream, chunk) {
  if (stream.writable && stream.writableLength < MAX_QUEUED) stream.write(chunk);
}

// Server-side meter: per-listener peak levels of the decoded PCM, time-stamped on the stream
// timeline (seconds of audio fed to ffmpeg = position in the MP3). Used by browsers whose Web Audio
// cannot analyse a live stream (iOS Safari): the page shows the level matching audio.currentTime.
const METER_WINDOWS_PER_S = 20;
const METER_KEEP = 30 * METER_WINDOWS_PER_S;   // ~30 s of history
const meters = new Map();                     // listener key -> [[t, dbL, dbR], ...]
const toDb = (x) => (x > 0 ? Math.max(-99, Math.round(200 * Math.log10(x)) / 10) : -99);
// sample format from parsePcmFormat(): float32 (FAAD2 builds of dablin) or s16 (fdk-aac builds)
const F32 = { float: true, bytes: 4 };
export function makeMeter(rate, channels, out, fmt = F32) {
  const win = Math.max(1, Math.round(rate / METER_WINDOWS_PER_S));
  const sb = fmt.bytes;
  const frameBytes = sb * channels;
  const read = fmt.float ? (b, o) => b.readFloatLE(o) : (b, o) => b.readInt16LE(o) / 32768;
  let rest = Buffer.alloc(0), n = 0, frames = 0, pl = 0, pr = 0;
  return (chunk) => {
    const b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    const usable = b.length - (b.length % frameBytes);
    for (let off = 0; off < usable; off += frameBytes) {
      const l = Math.abs(read(b, off));
      const r = channels > 1 ? Math.abs(read(b, off + sb)) : l;
      if (l > pl) pl = l;
      if (r > pr) pr = r;
      if (++n === win) {
        frames += n;
        out.push([Math.round(frames / rate * 1000) / 1000, toDb(pl), toDb(pr)]);
        n = 0; pl = 0; pr = 0;
      }
    }
    rest = Buffer.from(b.subarray(usable));
    if (out.length > METER_KEEP) out.splice(0, out.length - METER_KEEP);
  };
}
// Last failure reason per listener key, so the page can show it (an <audio> element cannot read
// the HTTP error body). Kept 5 min.
const lastErrors = new Map();   // key -> { reason, at }
export function playerLastError(key) {
  const e = lastErrors.get(String(key || ''));
  return e && Date.now() - e.at < 300000 ? e.reason : null;
}
const STALL_MS = 15000;   // no MP3 output for this long while the browser waits for data = stalled
const tail = (txt, n = 3) => String(txt || '').replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, '')
  .split('\n').map((l) => l.trim()).filter(Boolean).slice(-n).join(' | ');

export function playerLevels(key, since = 0) {
  const lv = meters.get(String(key || ''));
  return lv ? lv.filter((x) => x[0] > since) : null;
}

// PCM from dablin → whole frames only; for float32, NaN/Inf replaced by 0. LAME (ffmpeg libmp3lame)
// aborts on such values ("psymodel.c: calc_energy: Assertion `el >= 0' failed"), and a stream cut
// in the middle of a sample — or s16 read as float32 — is read as garbage floats (NaN, huge values).
// Returns (chunk) => Buffer of whole frames; the incomplete tail is kept for the next chunk.
export function makePcmSanitizer(channels, onInvalid = () => {}, fmt = F32) {
  const frameBytes = fmt.bytes * channels;
  let rest = Buffer.alloc(0);
  return (chunk) => {
    const b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    const usable = b.length - (b.length % frameBytes);
    rest = Buffer.from(b.subarray(usable));
    const out = Buffer.from(b.subarray(0, usable));   // own copy: aligned for the Float32Array view
    if (!fmt.float) return out;                       // s16: always valid, alignment only
    const f = new Float32Array(out.buffer, out.byteOffset, usable / 4);
    let bad = 0;
    for (let i = 0; i < f.length; i++) if (!Number.isFinite(f[i])) { f[i] = 0; bad++; }
    if (bad) onInvalid(bad);
    return out;
  };
}
// Keep only the last maxBytes of the start-up PCM, cutting on an 8-byte boundary (a whole frame
// for mono and stereo float32), so the stream stays sample-aligned.
export function trimAligned(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf;
  const cut = Math.ceil((buf.length - maxBytes) / 8) * 8;
  return buf.subarray(cut);
}
const EARLY_MAX_BYTES = 48000 * 2 * 4;   // ~1 s of 48 kHz stereo float32
const QUICK_LEAVE_MS = 2000;             // closed sooner without audio = station changed, logged as DEBUG

// dablin up to 1.15 prints "PCMOutput: format set; samplerate: 48000, channels: 2, output: 32bit float"
// ("32bit float" (FAAD2) or "16bit integer" (fdk-aac, and MP2)). dablin 1.16 (Debian 13) dropped the
// float32 output: always 16-bit, line without "output:" — so no output info = s16 (issue #82).
// Reading s16 as float32 makes garbage that crashes the MP3 encoder.
export function parsePcmFormat(text) {
  const m = /samplerate:\s*(\d+),\s*channels:\s*(\d+)(?:,\s*output:\s*(\d+)\s*bit\s*(\w+))?/.exec(text);
  if (!m) return null;
  const float = m[3] ? /float/i.test(m[4] || '') : false;   // no output info (dablin 1.16+): 16-bit
  return { rate: Number(m[1]), channels: Number(m[2]), float, bytes: float ? 4 : 2, ffmpegFormat: float ? 'f32le' : 's16le' };
}

/**
 * Stream one sub-channel as MP3 into an HTTP response.
 * @param {object} o
 * @param {number} o.port      ETI monitoring TCP port of odr-dabmux (127.0.0.1)
 * @param {number} o.subchId   sub-channel id in the .mux (1-based, mux order)
 * @param {boolean} o.dabPlus  true = DAB+ (-R), false = DAB/MP2 (-r)
 * @param {object} o.req / o.res  Express request / response
 * @param {function} o.log     (msg, level) => void
 */
export function streamService({ port, subchId, dabPlus = true, key = '', req, res, log }) {
  const who = listenerOf(key) || Symbol('listener');   // no key: counted on its own
  const mine = listeners.get(who) || new Set();
  // same page, another station: the previous stream ends now, without waiting for the browser to close it
  for (const c of [...mine]) if (c.key !== key) c.close();
  const me = { key, close: () => cleanup('station changed', true) };
  mine.add(me);
  listeners.set(who, mine);
  let done = false;
  let sock = null, dablin = null, ffmpeg = null, formatTimer = null;
  const levels = [];

  // byte counters per stage: tell which step stalls (mux output → dablin → ffmpeg)
  const bytes = { eti: 0, pcm: 0, mp3: 0 };
  let dablinErr = '', ffmpegErr = '', stallTimer = null;
  const counters = () => `mux ${bytes.eti} B, decoded ${bytes.pcm} B, MP3 ${bytes.mp3} B`;

  // normal = the listener closed the player; anything else is a failure → WARN in the logs
  const cleanup = (why, normal = false) => {
    if (done) return;
    done = true;
    mine.delete(me);
    if (!mine.size && listeners.get(who) === mine) listeners.delete(who);
    clearTimeout(formatTimer);
    clearInterval(stallTimer);
    if (key && meters.get(key) === levels) meters.delete(key);   // not those of the other connection of an iPhone
    try { sock?.destroy(); } catch { /* ignore */ }
    try { dablin?.kill('SIGTERM'); } catch { /* ignore */ }
    stopFfmpeg(ffmpeg);
    if (!res.headersSent) res.status(502).json({ error: why });
    else res.end();
    if (normal) {
      log(`player: stopped sub-channel ${subchId} (${why})`, 'DEBUG');
      return;
    }
    if (key) lastErrors.set(key, { reason: why, at: Date.now() });
    const details = [tail(dablinErr) && `dablin: ${tail(dablinErr)}`, tail(ffmpegErr) && `ffmpeg: ${tail(ffmpegErr)}`].filter(Boolean).join(' · ');
    log(`player: sub-channel ${subchId} FAILED — ${why} [${counters()}]${details ? ` — ${details}` : ''}`, 'WARN');
  };
  // listener left: normal if audio was flowing; if no audio was ever produced, the browser gave up
  // waiting → that is the failure to report (stage counters show where it blocked)
  // left within QUICK_LEAVE_MS without audio = station changed (⏭ pressed several times): not a failure
  const startedMs = Date.now();
  req.on('close', () => (bytes.mp3 > 0
    ? cleanup('listener disconnected', true)
    : Date.now() - startedMs < QUICK_LEAVE_MS
    ? cleanup('listener left before the first audio (station changed)', true)
    : cleanup(ffmpeg ? 'no audio produced (the browser gave up waiting)' : 'decoder found no audio before the browser gave up')));

  dablin = spawn('dablin', [dabPlus ? '-R' : '-r', String(subchId), '-p'], { stdio: ['pipe', 'pipe', 'pipe'] });
  dablin.on('error', (e) => cleanup(`dablin: ${e.message}`));
  dablin.on('exit', (code, sig) => cleanup(`decoder (dablin) stopped${code != null ? `, exit code ${code}` : ''}${sig ? `, ${sig}` : ''}`));
  dablin.stdin.on('error', () => { /* dablin gone: handled by exit */ });

  sock = net.connect({ host: '127.0.0.1', port });
  sock.on('error', (e) => cleanup(`mux monitoring output (port ${port}): ${e.message}`));
  sock.on('close', () => cleanup('mux monitoring output closed'));
  // Never slow down the mux output: always read it, drop data if the decoder lags behind
  sock.on('data', (b) => { bytes.eti += b.length; feed(dablin.stdin, b); });

  // Wait for the PCM format (sample rate depends on the service) before starting ffmpeg
  let stderrBuf = '';
  let earlyPcm = Buffer.alloc(0);
  formatTimer = setTimeout(() => cleanup(`sub-channel ${subchId} not found or no audio after ${FORMAT_TIMEOUT_MS / 1000} s`), FORMAT_TIMEOUT_MS);
  dablin.stdout.on('data', (b) => { bytes.pcm += b.length; });
  const early = (b) => { earlyPcm = trimAligned(Buffer.concat([earlyPcm, b]), EARLY_MAX_BYTES); };   // PCM before ffmpeg starts (~1 s kept, sample-aligned)
  dablin.stdout.on('data', early);
  const onStderr = (chunk) => {
    stderrBuf = (stderrBuf + chunk.toString()).slice(-4000);
    dablinErr = stderrBuf;
    const fmt = parsePcmFormat(stderrBuf);
    if (!fmt || ffmpeg || done) return;
    clearTimeout(formatTimer);
    dablin.stderr.off('data', onStderr);
    dablin.stderr.on('data', (c) => { dablinErr = (dablinErr + c.toString()).slice(-2000); });   // keep draining, keep the tail for the logs
    ffmpeg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error',
      '-f', fmt.ffmpegFormat, '-ar', String(fmt.rate), '-ac', String(fmt.channels), '-i', 'pipe:0',
      '-c:a', 'libmp3lame', '-b:a', '160k', '-f', 'mp3', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    ffmpeg.on('error', (e) => cleanup(`ffmpeg: ${e.message}`));
    ffmpeg.on('exit', (code, sig) => cleanup(`encoder (ffmpeg) stopped${code != null ? `, exit code ${code}` : ''}${sig ? `, ${sig}` : ''}`));
    ffmpeg.stdin.on('error', () => { /* ffmpeg gone: handled by exit */ });
    ffmpeg.stderr.on('data', (c) => { ffmpegErr = (ffmpegErr + c.toString()).slice(-2000); });
    ffmpeg.stdout.on('data', (b) => { bytes.mp3 += b.length; });
    // stall watchdog: no MP3 for STALL_MS while the browser is not the one holding back (no back-pressure)
    let lastMp3 = 0, lastMoveAt = Date.now();
    stallTimer = setInterval(() => {
      if (bytes.mp3 !== lastMp3 || res.writableNeedDrain) { lastMp3 = bytes.mp3; lastMoveAt = Date.now(); return; }
      if (Date.now() - lastMoveAt >= STALL_MS) cleanup(`stalled: no audio for ${STALL_MS / 1000} s`);
    }, 2500);
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    dablin.stdout.off('data', early);
    // meter sees exactly the PCM fed to ffmpeg, in the same order → same timeline as the MP3
    const meter = makeMeter(fmt.rate, fmt.channels, levels, fmt);
    if (key) meters.set(key, levels);
    let invalidLogged = false;
    const sanitize = makePcmSanitizer(fmt.channels, (n) => {
      if (invalidLogged) return;
      invalidLogged = true;
      log(`player: sub-channel ${subchId}: decoder produced ${n} invalid samples (NaN/Inf), replaced by silence`, 'WARN');
    }, fmt);
    const toEncoder = (b) => {
      const pcm = sanitize(b);
      if (!pcm.length) return;
      meter(pcm);
      // Downstream of the decoder, back-pressure: a slow browser slows ffmpeg and dablin, and the
      // excess is dropped at the decoder input (feed above) — never at the mux side.
      if (!ffmpeg.stdin.write(pcm)) {
        dablin.stdout.pause();
        ffmpeg.stdin.once('drain', () => dablin.stdout.resume());
      }
    };
    toEncoder(earlyPcm);
    earlyPcm = Buffer.alloc(0);
    dablin.stdout.on('data', toEncoder);
    ffmpeg.stdout.pipe(res, { end: false });   // only cleanup() ends the response, after logging why
    log(`player: playing sub-channel ${subchId} (${fmt.rate} Hz, ${fmt.channels} ch, ${fmt.float ? 'float32' : 's16'} PCM)`);
  };
  dablin.stderr.on('data', onStderr);
}

export function acquireListenerSlot(key = '') {
  const mine = listeners.get(listenerOf(key));
  if (!mine) return listeners.size < PLAYER_MAX_LISTENERS;
  return [...mine].filter((c) => c.key === key).length < MAX_CONNECTIONS;
}
