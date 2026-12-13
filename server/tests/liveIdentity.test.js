// ON AIR, service name (PS8 / PS16) and PTY sent to the running odr-dabmux through its remote control
// (ZMQ REP, remotecontrol.zmqendpoint) — appState.applyLiveIdentity + odr/dabmuxStats.js dabmuxRcSet.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';
import { dabmuxRcSet, encodeFrame, parseFrames } from '../src/odr/dabmuxStats.js';

// Minimal ZMTP 3 REP peer: records every request (frames after the empty delimiter), answers reply(parts)
function fakeRc(reply = () => ['ok']) {
  const got = [];
  const server = net.createServer((sock) => {
    const g = Buffer.alloc(64); g[0] = 0xff; g[9] = 0x7f; g[10] = 3; g.write('NULL', 12, 'ascii'); g[32] = 1;
    sock.write(g);
    const name = Buffer.from('READY'), key = Buffer.from('Socket-Type'), val = Buffer.from('REP');
    const vlen = Buffer.alloc(4); vlen.writeUInt32BE(val.length);
    sock.write(encodeFrame(Buffer.concat([Buffer.from([5]), name, Buffer.from([key.length]), key, vlen, val]), { command: true }));
    let buf = Buffer.alloc(0), greeted = false, parts = [];
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      if (!greeted) { if (buf.length < 64) return; greeted = true; buf = buf.subarray(64); }
      const { frames, offset } = parseFrames(buf); buf = buf.subarray(offset);
      for (const f of frames) {
        if (f.flags & 0x04) continue;
        parts.push(f.body.toString());
        if (!(f.flags & 0x01)) {
          const req = parts.filter((p) => p.length); parts = []; got.push(req);
          const r = reply(req);
          sock.write(encodeFrame(Buffer.alloc(0), { more: true }));
          r.forEach((p, i) => sock.write(encodeFrame(Buffer.from(p), { more: i < r.length - 1 })));
        }
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ got, port: server.address().port, close: () => server.close() })));
}

function makeState(rcPort, logs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-live-'));
  fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
  const preset = JSON.parse(fs.readFileSync(new URL('./fixtures/preset-7-services.json', import.meta.url)));
  preset.services.forEach((s, i) => { s.enabled = i < 3; s.ui = { ...s.ui, order: 3 - i }; });   // order reversed
  fs.writeFileSync(path.join(dir, 'presets', 'demo.json'), JSON.stringify(preset));
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.dabmux.zmqEndpoint = `tcp://lo:${rcPort}`;
  const pm = { procs: new Map(), binaryExists: () => true, isRunning: () => false, spawn() {}, async stop() {}, async stopAll() {} };
  const st = new AppState({ settings, dataDir: dir, logger: { line: (s, m, l) => logs.push(`${l || 'INFO'} ${s} ${m}`) }, processManager: pm });
  st.muxRunning = true;
  return { st, dir, ids: preset.services.slice(0, 3).map((s) => s.id) };
}
const svcOf = (st, id) => st.preset.services.find((s) => s.id === id);

describe('name and PTY changed on air (odr-dabmux remote control)', () => {
  it('dabmuxRcSet: one multipart set, ok resolves, fail rejects with the reason', async (t) => {
    t.after(() => t.rc?.close());
    const rc = t.rc = await fakeRc((req) => (req[3] === 'bad' ? ['fail', 'Short label bad is not subset'] : ['ok']));
    await dabmuxRcSet(rc.port, 'srv_1', 'label', 'Long,Short');
    assert.deepEqual(rc.got[0], ['set', 'srv_1', 'label', 'Long,Short']);
    await assert.rejects(dabmuxRcSet(rc.port, 'srv_1', 'label', 'bad'), /not subset/);
  });

  it('sent to srv_N in the mux order, saved in the preset, no restart', async (t) => {
    t.after(() => t.rc?.close());
    const rc = t.rc = await fakeRc();
    const logs = [];
    const { st, ids } = makeState(rc.port, logs);
    const id = ids[2];   // order 1 → srv_1
    const r = await st.applyLiveIdentity(id, { identity: { ps8: 'NEWNAME', ps16: 'NEWNAME Radio', pty: 12 } });
    assert.deepEqual(r.applied.sort(), ['identity.ps16', 'identity.ps8', 'identity.pty']);
    assert.deepEqual(rc.got, [['set', 'srv_1', 'label', 'NEWNAME Radio,NEWNAME'], ['set', 'srv_1', 'pty', '12']]);
    assert.equal(svcOf(st, id).identity.ps8, 'NEWNAME');
    assert.equal(svcOf(st, id).identity.pty, 12);
    const saved = JSON.parse(fs.readFileSync(path.join(st.presetsDir, 'demo.json'), 'utf8'));
    assert.equal(saved.services.find((s) => s.id === id).identity.ps16, 'NEWNAME Radio');
    assert.ok(logs.some((l) => l.includes('changed on air without restart')));
    // setService afterwards (same body, as the route does): nothing left waiting
    st.setService(id, { identity: { ps8: 'NEWNAME', ps16: 'NEWNAME Radio', pty: 12 } });
    assert.deepEqual(st.getState().pendingMux, {});
  });

  it('PTY changed on air after an earlier edit: no PENDING hint on the row (rt.pendingRestart)', async (t) => {
    t.after(() => t.rc?.close());
    const rc = t.rc = await fakeRc();
    const { st, ids } = makeState(rc.port);
    const id = ids[0];
    st.serviceRuntime.set(id, {});
    st.setService(id, { audio: { gainDb: 2 } });               // earlier edit ON AIR: appliedConfig remembered
    const pty = (svcOf(st, id).identity.pty ?? 10) === 12 ? 13 : 12;
    await st.applyLiveIdentity(id, { identity: { pty } });
    st.setService(id, { identity: { pty } });                  // the route saves the same body afterwards
    assert.ok(!st.serviceRuntime.get(id).pendingRestart.includes('pty'));
  });

  it('refused by dabmux or a comma → not applied, the route then keeps it waiting (deferMux)', async (t) => {
    t.after(() => t.rc?.close());
    const rc = t.rc = await fakeRc(() => ['fail', 'nope']);
    const { st, ids } = makeState(rc.port);
    const id = ids[0];
    const old = svcOf(st, id).identity.ps8;
    const r = await st.applyLiveIdentity(id, { identity: { ps8: 'OTHER', ps16: 'OTHER' } });
    assert.deepEqual(r.applied, []);
    assert.match(r.error, /nope/);
    assert.equal(svcOf(st, id).identity.ps8, old);
    st.setService(id, { identity: { ps8: 'OTHER', ps16: 'OTHER' }, deferMux: true });
    assert.equal(st.getState().pendingMux[id]['identity.ps8'], 'OTHER');
    const c = await st.applyLiveIdentity(id, { identity: { ps8: 'A,B', ps16: 'A,B' } });
    assert.match(c.error, /comma/);
  });

  it('set answered with an error but the value is on air (late answer): read back, counted as applied', async (t) => {
    t.after(() => t.rc?.close());
    const rc = t.rc = await fakeRc((req) => (req[0] === 'set' ? ['fail', 'timeout'] : [req[2] === 'pty' ? '5' : 'LATE Radio,LATE']));
    const { st, ids } = makeState(rc.port);
    const r = await st.applyLiveIdentity(ids[0], { identity: { ps8: 'LATE', ps16: 'LATE Radio', pty: 5 } });
    assert.deepEqual(r.applied.sort(), ['identity.ps16', 'identity.ps8', 'identity.pty']);
    assert.equal(svcOf(st, ids[0]).identity.ps8, 'LATE');
    assert.deepEqual(rc.got.map((g) => g[0]), ['set', 'get', 'set', 'get']);
  });

  it('a name already waiting is dropped from the waiting changes once changed on air', async (t) => {
    t.after(() => t.rc?.close());
    const rc = t.rc = await fakeRc();
    const { st, ids } = makeState(rc.port);
    const id = ids[1];
    st.setService(id, { identity: { ps8: 'LATER', ps16: 'LATER' }, dab: { bitrateKbps: 96 }, deferMux: true });
    assert.equal(st.getState().pendingMux[id]['identity.ps8'], 'LATER');
    await st.applyLiveIdentity(id, { identity: { ps8: 'NOW', ps16: 'NOW' } });
    assert.deepEqual(Object.keys(st.getState().pendingMux[id]), ['dab.bitrateKbps']);
    assert.equal(svcOf(st, id).identity.ps8, 'NOW');
  });

  it('nothing sent: mux off, service OFF, unchanged values, PI change', async (t) => {
    t.after(() => t.rc?.close());
    const rc = t.rc = await fakeRc();
    const { st, ids } = makeState(rc.port);
    const off = st.preset.services.find((s) => s.enabled === false).id;
    assert.deepEqual(await st.applyLiveIdentity(off, { identity: { ps8: 'X' } }), { applied: [], error: '' });
    const s0 = svcOf(st, ids[0]);
    await st.applyLiveIdentity(ids[0], { identity: { ps8: s0.identity.ps8, pty: s0.identity.pty } });
    await st.applyLiveIdentity(ids[0], { identity: { pi: '0xABCD', ps8: 'X' } });
    st.muxRunning = false;
    await st.applyLiveIdentity(ids[0], { identity: { ps8: 'X' } });
    assert.equal(rc.got.length, 0);
  });
});
