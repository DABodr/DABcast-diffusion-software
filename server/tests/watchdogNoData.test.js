// Watchdog: an encoder that runs but sends nothing to odr-dabmux (input state NoData) is stopped after
// 30 s and then handled as a crash — a blocked stream used to stay RUNNING until the mux was restarted
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { AppState, noDataRestartDue } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';
import { buildGreeting, buildReady, encodeFrame, parseFrames } from '../src/odr/dabmuxStats.js';

describe('noDataRestartDue — encoder alive, dabmux input without data', () => {
  const T0 = 1_000_000;

  it('restarts after 30 s of NoData in a row, not before', () => {
    const rt = { lastStartMs: T0 - 60000 };
    assert.equal(noDataRestartDue(rt, 'NoData', T0), false);
    assert.equal(noDataRestartDue(rt, 'NoData', T0 + 29000), false);
    assert.equal(noDataRestartDue(rt, 'NoData', T0 + 30000), true);
  });

  it('does nothing while the encoder runs for less than 30 s (start-up prebuffering)', () => {
    const rt = { lastStartMs: T0 };
    assert.equal(noDataRestartDue(rt, 'NoData', T0), false);
    assert.equal(noDataRestartDue(rt, 'NoData', T0 + 20000), false);
    assert.equal(noDataRestartDue(rt, 'NoData', T0 + 30000), true);
  });

  it('starts counting again when data comes back (Streaming, Silence, Unstable)', () => {
    for (const back of ['Streaming', 'Silence', 'Unstable']) {
      const rt = { lastStartMs: T0 - 60000 };
      noDataRestartDue(rt, 'NoData', T0);
      assert.equal(noDataRestartDue(rt, back, T0 + 20000), false);
      assert.equal(noDataRestartDue(rt, 'NoData', T0 + 25000), false);
      assert.equal(noDataRestartDue(rt, 'NoData', T0 + 54000), false);
      assert.equal(noDataRestartDue(rt, 'NoData', T0 + 55000), true);
    }
  });

  it('takes no action when the stats are not available', () => {
    const rt = { lastStartMs: T0 - 60000 };
    noDataRestartDue(rt, 'NoData', T0);
    assert.equal(noDataRestartDue(rt, undefined, T0 + 40000), false);
    assert.equal(noDataRestartDue(rt, 'NoData', T0 + 41000), false);   // counting restarted
  });
});

// Minimal fake ZMTP 3 REP peer (same as dabmuxStats.test.js): answers each request with `reply`
function fakeRep(reply) {
  const srv = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let greeted = false;
    let parts = [];
    sock.write(buildGreeting());
    sock.write(buildReady('REP'));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!greeted) { if (buf.length < 64) return; greeted = true; buf = buf.subarray(64); }
      const { frames, offset } = parseFrames(buf);
      buf = buf.subarray(offset);
      for (const f of frames) {
        if (f.flags & 0x04) continue;
        parts.push(f.body.toString());
        if (!(f.flags & 0x01)) {
          parts = [];
          sock.write(encodeFrame(Buffer.alloc(0), { more: true }));
          sock.write(encodeFrame(Buffer.from(reply)));
        }
      }
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

describe('_dabmuxInputStats — sub_N mapped to the services like muxBuilder', () => {
  let dir, state, srv;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-nodata-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    const svc = (id, order, enabled) => ({ id, enabled, ui: { order }, input: { mode: 'GSTREAMER', uri: null }, network: { ediOutputTcp: { port: 9000 + order } } });
    fs.writeFileSync(path.join(dir, 'presets', 'demo.json'), JSON.stringify({
      id: 'demo', name: 'demo',
      // mux order: AAAA (order 1) = sub_1, CCCC (order 3) = sub_2; BBBB is OFF (not in the .mux)
      services: [svc('CCCC', 3, true), svc('BBBB', 2, false), svc('AAAA', 1, true)]
    }));
    srv = await fakeRep(JSON.stringify({ values: {
      sub_1: { inputstat: { state: 'Streaming (3)', num_underruns: 0 } },
      sub_2: { inputstat: { state: 'NoData (1)', num_underruns: 120 } }
    } }));
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.dabmux = { ...settings.dabmux, managementPort: srv.address().port };
    state = new AppState({ settings, dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
  });

  after(() => { srv?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('returns the input state of each service ON, by service id', async () => {
    const stats = await state._dabmuxInputStats();
    assert.equal(stats.AAAA.state, 'Streaming');
    assert.equal(stats.CCCC.state, 'NoData');
    assert.equal(stats.BBBB, undefined);
  });

  it('returns null when the management port is off or does not answer', async () => {
    const port = state.settings.dabmux.managementPort;
    state.settings.dabmux.managementPort = 0;
    assert.equal(await state._dabmuxInputStats(), null);
    const closed = net.createServer();
    await new Promise((r) => closed.listen(0, '127.0.0.1', r));
    state.settings.dabmux.managementPort = closed.address().port;
    closed.close();
    assert.equal(await state._dabmuxInputStats(), null);
    state.settings.dabmux.managementPort = port;
  });

  it('a watchdog tick stops the encoder of the service in NoData for 30 s, not the others', async (t) => {
    const stopped = [];
    state.pm = { isRunning: () => true, stop: async (key) => { stopped.push(key); } };
    for (const s of state.preset.services) s.watchdog = { enabled: true, silenceThresholdSec: 10 };
    state._initRuntime();
    const old = Date.now() - 60000;   // encoders running for 60 s, NoData seen 60 s ago
    for (const id of ['AAAA', 'CCCC']) Object.assign(state.serviceRuntime.get(id), { lastStartMs: old, noDataSinceMs: old, encWasAlive: true });
    state._startProbeLoop = () => {};   // no probe encoder in this test
    state.muxRunning = true;
    t.mock.timers.enable({ apis: ['setInterval'] });
    state._startWatchdog();
    t.mock.timers.tick(5000);           // one watchdog tick
    const until = Date.now() + 3000;
    while ((state._watchdogRunning || !stopped.length) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    state._stopWatchdog();
    state.muxRunning = false;
    assert.deepEqual(stopped.filter((k) => k.startsWith('svc:')), ['svc:CCCC:audioenc']);   // AAAA (Streaming) untouched; the probe is stopped by _stopWatchdog
    assert.equal(state.serviceRuntime.get('CCCC').noDataSinceMs, 0);
  });
});
