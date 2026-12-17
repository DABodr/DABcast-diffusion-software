// Anti-dropout buffer (input.dropoutBufferSec, src/streamBuffer.js): pure parts, command, appState wiring,
// and one end-to-end run (local stream server → ffmpeg → buffer → FIFO) when ffmpeg is installed.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bufferCore, dropoutBufferSec, StreamBufferManager } from '../src/streamBuffer.js';
import { buildAudioEncCommand } from '../src/odr/commandBuilder.js';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const core = bufferCore();
const RATE = 48000;

function sine(frames, freq, ch = 2, amp = 12000, phase0 = 0) {
  const a = new Int16Array(frames * ch);
  for (let f = 0; f < frames; f++) for (let c = 0; c < ch; c++) a[f * ch + c] = Math.round(amp * Math.sin(phase0 + 2 * Math.PI * freq * f / RATE));
  return a;
}

describe('dropoutBufferSec', () => {
  const svc = (sec, mode = 'GSTREAMER') => ({ input: { mode, dropoutBufferSec: sec } });
  it('is off when absent or 0 (old presets)', () => {
    assert.equal(dropoutBufferSec({ input: { mode: 'GSTREAMER' } }, 'http://x/live'), 0);
    assert.equal(dropoutBufferSec(svc(0), 'http://x/live'), 0);
  });
  it('applies to web streams only (HTTP / HTTPS / HLS), not to direct inputs, cards or AES67', () => {
    assert.equal(dropoutBufferSec(svc(15), 'https://x/live.m3u8'), 15);
    assert.equal(dropoutBufferSec(svc(15, 'VLC'), 'http://x/live'), 15);
    assert.equal(dropoutBufferSec(svc(15, 'ALSA'), 'plughw:1,0'), 0);
    assert.equal(dropoutBufferSec(svc(15, 'ALSA'), 'http://backup/live'), 15);   // web backup of a sound card
    assert.equal(dropoutBufferSec(svc(15, 'AES67'), 'aes67://239.1.1.1:5004'), 0);
    assert.equal(dropoutBufferSec(svc(15, 'ZMQ'), 'http://x/live'), 0);
  });
  it('is kept within 2 … 120 s', () => {
    assert.equal(dropoutBufferSec(svc(1), 'http://x'), 2);
    assert.equal(dropoutBufferSec(svc(999), 'http://x'), 120);
  });
});

describe('buffer core', () => {
  const table = core.makeSincTable();

  it('passes the audio through untouched at speed 1', () => {
    const ring = new core.Ring(RATE, 2);
    const src = sine(4800, 997);
    ring.push(src);
    const out = new Int16Array(4800 * 2);
    const st = { frac: 0 };
    assert.equal(core.render(ring, out, 4800, 1, st, table), 4800);
    assert.deepEqual(out, src);
    assert.equal(ring.level, 0);
  });

  it('reads 0.5 % slower with a clean result (refill), and stops when the buffer runs out', () => {
    const ring = new core.Ring(RATE * 2, 2);
    ring.push(sine(RATE, 1000));
    const n = 24000;
    const out = new Int16Array(n * 2);
    const st = { frac: 0 };
    assert.equal(core.render(ring, out, n, 0.995, st, table), n);
    assert.ok(Math.abs((RATE - ring.level) - n * 0.995) < 2, `consumed ${RATE - ring.level}`);
    // output = a 995 Hz sine: residual against the ideal one ≥ 60 dB down (skip the start: history was silence)
    let err = 0; let sig = 0;
    for (let f = 1000; f < n; f++) {
      const ideal = 12000 * Math.sin(2 * Math.PI * 1000 * (f * 0.995) / RATE);
      const d = out[f * 2] - ideal; err += d * d; sig += ideal * ideal;
    }
    assert.ok(10 * Math.log10(sig / err) > 60, `SNR ${(10 * Math.log10(sig / err)).toFixed(1)} dB`);
    const more = core.render(ring, new Int16Array(RATE * 2), RATE, 0.995, st, table);
    assert.ok(more < RATE, 'stops at the end of the buffered audio');
  });

  it('drops the oldest audio when full', () => {
    const ring = new core.Ring(1000, 2);
    assert.equal(ring.push(new Int16Array(900 * 2)), 0);
    const dropped = ring.push(new Int16Array(900 * 2));
    assert.ok(dropped > 0);
    assert.ok(ring.level <= ring.cap - core.HIST - 1);
  });

  it('speed control: dead band, slow refill below the target, ±0.5 % (1.5 % below half / well above), slew limited', () => {
    assert.equal(core.nextSpeed(0, 15.1, 15, 1, 0), 0);                 // within ±0.25 s: untouched
    const e1 = core.nextSpeed(0, 10, 15, 1, 0);
    assert.ok(e1 < 0 && e1 >= -0.0005, `one second: ${e1}`);            // below target → slower, 0.05 %/s at most
    let e = 0; for (let i = 0; i < 100; i++) e = core.nextSpeed(e, 10, 15, 1, 0);
    assert.equal(e, -core.MAX_SPEED);                                     // above half the target: 0.5 % at most
    e = 0; for (let i = 0; i < 100; i++) e = core.nextSpeed(e, 5, 15, 1, 0);
    assert.equal(e, -core.REFILL_SPEED);                                  // below half: 1.5 %, reached gradually
    for (let i = 0; i < 100; i++) e = core.nextSpeed(e, 10, 15, 1, 0);
    assert.equal(e, -core.MAX_SPEED);                                     // back above half: 0.5 % again
    e = 0; for (let i = 0; i < 100; i++) e = core.nextSpeed(e, 18, 15, 1, 0);
    assert.equal(e, core.MAX_SPEED);                                      // a little above the target: 0.5 % at most
    e = 0; for (let i = 0; i < 100; i++) e = core.nextSpeed(e, 25, 15, 1, 0);
    assert.equal(e, core.REFILL_SPEED);                                   // well above (> 15 + 3.75 s): up to 1.5 % faster (22 s → 1.4 %)
    for (let i = 0; i < 100; i++) e = core.nextSpeed(e, 18, 15, 1, 0);
    assert.equal(e, core.MAX_SPEED);                                      // back near the target: 0.5 % again
    assert.ok(core.nextSpeed(0, 15, 15, 1, 0.3) > 0, 'between two samples: moves on to the next sample');
  });

  it('reads ICY titles (UTF-8 or Latin-1), reconnections and errors from ffmpeg', () => {
    const t = core.parseFfmpegLine(Buffer.from('[http @ 0x55] [verbose] Metadata update for StreamTitle: Zaz - Je veux é'));
    assert.deepEqual(t, { title: 'Zaz - Je veux é' });
    const latin = Buffer.concat([Buffer.from('[http @ 0x55] [verbose] Metadata update for StreamTitle: Caf'), Buffer.from([0xe9])]);
    assert.deepEqual(core.parseFfmpegLine(latin), { title: 'Café' });
    assert.deepEqual(core.parseFfmpegLine(Buffer.from('[http @ 0x1] [warning] Will reconnect at 62400 in 0 second(s), error=Connection timed out.')),
      { reconnect: 'Connection timed out.' });
    assert.deepEqual(core.parseFfmpegLine(Buffer.from('[http @ 0x1] [error] HTTP error 404 Not Found')), { error: 'HTTP error 404 Not Found' });
    assert.equal(core.parseFfmpegLine(Buffer.from('[mp3 @ 0x1] [info] Skipping 237 bytes of junk at 0.')), null);
  });
});

describe('buildAudioEncCommand with the anti-dropout buffer', () => {
  const svc = {
    input: { mode: 'GSTREAMER', uri: 'http://s/live' }, dab: { bitrateKbps: 88, padSize: 40 },
    audio: { channels: 2, sampleRateHz: 48000, gainDb: 2, codecArgs: ['--sbr'] },
    pad: { fifoName: 'F408' }, network: { ediOutputTcp: { port: 9001 } },
  };
  it('reads raw PCM from the FIFO: no player flag, no -w', () => {
    const { bin, args } = buildAudioEncCommand({ svc, activeUri: 'http://s/live', mtaPath: '/r/F408.mta', dropoutFifo: '/r/F408.pcm' });
    assert.equal(bin, 'odr-audioenc');
    assert.deepEqual(args, ['--sbr', '-l', '-i', '/r/F408.pcm', '-f', 'raw', '-c', '2', '-p', '40', '-b', '88', '-r', '48000', '-g', '2',
      '-s', '180', '-o', 'tcp://localhost:9001', '-P', 'F408']);
  });
  it('is unchanged without it', () => {
    const { args } = buildAudioEncCommand({ svc, activeUri: 'http://s/live', mtaPath: '/r/F408.mta' });
    assert.ok(args.includes('-G') && args.includes('-w') && !args.includes('-i'));
  });
});

describe('appState wiring', () => {
  let dir, state, svcId;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-dropout-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, 'fixtures/preset-7-services.json'), path.join(dir, 'presets', 'demo.json'));
    state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    svcId = state.preset.services[0].id;
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('old presets: absent (off); saved within 0 / 2 … 120 s', () => {
    assert.ok(!state.preset.services[0].input.dropoutBufferSec);
    state.setService(svcId, { input: { dropoutBufferSec: 15 } });
    assert.equal(state.preset.services[0].input.dropoutBufferSec, 15);
    state.setService(svcId, { input: { dropoutBufferSec: 500 } });
    assert.equal(state.preset.services[0].input.dropoutBufferSec, 120);
    state.setService(svcId, { input: { dropoutBufferSec: 0 } });
    assert.equal(state.preset.services[0].input.dropoutBufferSec, 0);
  });

  it('URL metadata follow the audio delay of the buffer', () => {
    const svc = state.preset.services[0];
    const rt = { };
    let delay = 0;
    state.streamBuffers.delayMs = () => delay;
    assert.equal(state._dropoutDelayed(svc, rt, 'A'), 'A');           // no buffer: unchanged
    delay = 10000;
    const t0 = Date.now();
    const realNow = Date.now;
    try {
      Date.now = () => t0;
      assert.equal(state._dropoutDelayed(svc, rt, 'A'), 'A');
      Date.now = () => t0 + 5000;
      assert.equal(state._dropoutDelayed(svc, rt, 'B'), 'A');         // B read 0 s ago, audio 10 s late: still A
      Date.now = () => t0 + 14000;
      assert.equal(state._dropoutDelayed(svc, rt, 'B'), 'A');
      Date.now = () => t0 + 15500;
      assert.equal(state._dropoutDelayed(svc, rt, 'B'), 'B');         // 10 s after B was read
    } finally { Date.now = realNow; }
  });
});

let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { hasFfmpeg = false; }

describe('end to end (ffmpeg)', { skip: !hasFfmpeg && 'ffmpeg not installed' }, () => {
  it('plays at real time, covers a 2 s drop, delays the ICY title, stops the reader when empty', { timeout: 40000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-dropout-e2e-'));
    const mp3 = path.join(dir, 'tone.mp3');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=440:d=30', '-ac', '2', '-ar', '48000', '-b:a', '128k', '-y', mp3]);
    const data = fs.readFileSync(mp3);
    const MI = 8000;   // 128 kbps: one ICY block every 0.5 s
    let pos = 0; let n = 0;
    const meta = (t) => { const s = `StreamTitle='${t}';`; const len = Math.ceil(Buffer.byteLength(s) / 16); const b = Buffer.alloc(1 + len * 16); b[0] = len; b.write(s, 1); return b; };
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'icy-metaint': String(MI) });
      const send = () => { const o = pos % (data.length - MI); res.write(data.subarray(o, o + MI)); pos += MI; n++; res.write(meta(n < 12 ? 'First - Song' : 'Second - Song')); };
      send(); send();
      const t = setInterval(send, 500);
      res.on('close', () => clearInterval(t));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/live`;
    const fifo = path.join(dir, 'A.pcm'); const mta = path.join(dir, 'A.mta');
    const logs = [];
    const m = new StreamBufferManager({ logger: { line: (s, t, l) => logs.push(`${l} ${t}`) } });
    const svc = { id: 'A', input: { mode: 'GSTREAMER', dropoutBufferSec: 3 }, audio: { sampleRateHz: 48000, channels: 2 } };
    assert.equal(m.prepare(svc, url, { fifoPath: fifo, mtaPath: mta, prefillSec: 3 }), fifo);
    let bytes = 0; let first = 0; let ended = 0;
    const rs = fs.createReadStream(fifo);
    rs.on('data', (b) => { if (!first) first = Date.now(); bytes += b.length; });
    rs.on('end', () => { ended = Date.now(); });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      await sleep(6500);
      const playedSec = bytes / (RATE * 4);
      const wallSec = (Date.now() - first) / 1000;
      assert.ok(first > 0, 'audio reached the FIFO');
      assert.ok(Math.abs(playedSec - wallSec) < 0.3, `real-time pace: ${playedSec.toFixed(2)} s in ${wallSec.toFixed(2)} s`);
      assert.equal(fs.readFileSync(mta, 'utf8'), 'First - Song');   // 'Second' sent at ~5 s, on air ~3 s later (~8 s)
      m.test('A', 'stall', 2);
      await sleep(4000);
      assert.equal(ended, 0, 'a 2 s drop is covered: the encoder never saw the end');
      assert.ok(logs.some((l) => /^INFO .*covered by the anti-dropout buffer/.test(l)), logs.join('\n'));   // nothing lost on air: INFO, no alert
      await sleep(2000);
      assert.equal(fs.readFileSync(mta, 'utf8'), 'Second - Song');
      server.closeAllConnections(); server.close();
      m.test('A', 'drop', 0);
      await sleep(7000);
      assert.ok(ended > 0, 'stream gone and buffer empty: EOF for the encoder (watchdog path)');
      assert.ok(logs.some((l) => /buffer empty/.test(l)), logs.join('\n'));
    } finally {
      m.stopAll();
      rs.destroy();
      server.close();
      await m.worker?.terminate();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ffmpeg that cannot start', () => {
  it('is started again (Node emits no exit event then), logged once a minute', { timeout: 15000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-dropout-nobin-'));
    const logs = [];
    const m = new StreamBufferManager({ ffmpegBin: path.join(dir, 'no-ffmpeg'), logger: { line: (s, t, l) => logs.push(`${l} ${t}`) } });
    const svc = { id: 'B', input: { mode: 'GSTREAMER', dropoutBufferSec: 5 }, audio: { sampleRateHz: 48000, channels: 2 } };
    try {
      m.prepare(svc, 'http://127.0.0.1:9/live', { fifoPath: path.join(dir, 'B.pcm'), mtaPath: path.join(dir, 'B.mta'), prefillSec: 3 });
      await new Promise((r) => setTimeout(r, 3500));   // retries after 0.3, 0.6, 1.2 s…
      assert.ok((m.status.get('B')?.reconnects || 0) >= 3, `retried: ${JSON.stringify(m.status.get('B'))}`);
      assert.equal(logs.filter((l) => /cannot start .*no-ffmpeg/.test(l)).length, 1, logs.join('\n'));
    } finally {
      m.stopAll();
      await m.worker?.terminate();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
