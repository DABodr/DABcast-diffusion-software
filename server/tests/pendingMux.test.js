// ON AIR changes of .mux fields saved 'for the next multiplex restart' (setService deferMux, appState._pendingMux):
// never in the preset while ON AIR (encoders restarted ON AIR use it), applied when the mux is off, all or nothing.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';

function fakePm() {
  const procs = new Map();
  return {
    procs,
    binaryExists: () => true,
    isRunning: (key) => procs.has(key),
    spawn(key, bin, args, opts = {}) { procs.set(key, { bin, args, opts }); },
    async stop(key) { const p = procs.get(key); if (!p) return; procs.delete(key); p.opts?.onExit?.(null); },
    async stopAll(prefix) { for (const k of [...procs.keys()]) if (k.startsWith(prefix)) await this.stop(k); },
  };
}
function makeDir({ enabled = 2 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-pending-'));
  fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
  const preset = JSON.parse(fs.readFileSync(new URL('./fixtures/preset-7-services.json', import.meta.url)));
  preset.services.forEach((s, i) => { s.enabled = i < enabled; });
  fs.writeFileSync(path.join(dir, 'presets', 'demo.json'), JSON.stringify(preset));
  return dir;
}
function makeState(dir, logs = []) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.dabmux.txMode = 'EASYDAB';
  return new AppState({ settings, dataDir: dir, logger: { line: (scope, msg, level) => logs.push(`${level || 'INFO'} ${scope} ${msg}`) }, processManager: fakePm() });
}
const svc = (st, id) => st.preset.services.find((s) => s.id === id);
const pendingFile = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'runtime', 'pending-mux.json'), 'utf8'));

describe('changes waiting for a multiplex restart (deferMux)', () => {
  it('ON AIR, deferMux: .mux fields wait (preset unchanged), other fields applied now, shown by getState', () => {
    const dir = makeDir();
    const st = makeState(dir);
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 96 }, input: { zmqBuffer: 80, zmqPrebuffering: 40 }, audio: { gainDb: 3, channels: 1 } });
    assert.equal(svc(st, 'FBFE').dab.bitrateKbps, 88);        // the encoders restarted ON AIR keep the on-air bitrate
    assert.equal(svc(st, 'FBFE').input.zmqBuffer, 40);
    assert.equal(svc(st, 'FBFE').audio.channels, 2);          // waits too with deferMux
    assert.equal(svc(st, 'FBFE').audio.gainDb, 3);            // not a .mux field: applied now
    const want = { 'dab.bitrateKbps': 96, 'input.zmqBuffer': 80, 'input.zmqPrebuffering': 40, 'audio.channels': 1 };
    assert.deepEqual(st.getState().pendingMux, { FBFE: want });
    assert.deepEqual(pendingFile(dir), { FBFE: want });
  });

  it('ON AIR without deferMux (old clients): .mux fields ignored as before, nothing waiting', () => {
    const st = makeState(makeDir());
    st.muxRunning = true;
    st.setService('FBFE', { dab: { bitrateKbps: 96 } });
    assert.equal(svc(st, 'FBFE').dab.bitrateKbps, 88);
    assert.deepEqual(st.getState().pendingMux, {});
  });

  it('a second save merges; a value set back to the on-air one is no longer waiting', () => {
    const st = makeState(makeDir());
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 96 } });
    st.setService('FBFE', { deferMux: true, input: { zmqBuffer: 80 } });
    assert.deepEqual(st._pendingMux.FBFE, { 'dab.bitrateKbps': 96, 'input.zmqBuffer': 80 });
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 88 }, input: { zmqBuffer: 40 } });
    assert.deepEqual(st.getState().pendingMux, {});
  });

  it('a field absent from the preset and sent with its default by the form is not a change (ediTransport udp…)', () => {
    const st = makeState(makeDir());
    st.muxRunning = true;
    delete svc(st, 'FBFE').input.ediTransport;
    delete svc(st, 'FBFE').dab.padSize;
    st.setService('FBFE', { deferMux: true, identity: { ps8: 'StationB', ps16: 'StationB 5' }, dab: { padSize: 58 }, input: { ediTransport: 'udp', zmqBuffer: 40, zmqPrebuffering: 20 }, pad: { sls: { enabled: true } } });
    assert.deepEqual(st.getState().pendingMux, { FBFE: { 'identity.ps16': 'StationB 5' } });
  });

  it('ON / OFF waiting: service unchanged on air until the restart, then turned ON / OFF', async () => {
    const st = makeState(makeDir({ enabled: 2 }));   // FBFE, F9A3 ON — the others OFF
    st.muxRunning = true;
    st.setService('F789', { deferMux: true, enabled: true });    // OFF → ON later
    st.setService('F9A3', { deferMux: true, enabled: false });   // ON → OFF later
    assert.equal(svc(st, 'F789').enabled, false);                 // still out of the .mux, no encoder
    assert.equal(svc(st, 'F9A3').enabled, true);                  // still on air
    assert.deepEqual(st.getState().pendingMux, { F789: { enabled: true }, F9A3: { enabled: false } });
    await st.stopMux();
    assert.equal(svc(st, 'F789').enabled, true);
    assert.equal(svc(st, 'F9A3').enabled, false);
  });

  it('ON / OFF waiting: never every service OFF, capacity counted, one change cancelled alone', () => {
    const st = makeState(makeDir({ enabled: 1 }));
    st.muxRunning = true;
    assert.throws(() => st.setService('FBFE', { deferMux: true, enabled: false }), /At least one service must stay ON/);
    st.setService('F9A3', { deferMux: true, enabled: true, input: { zmqBuffer: 80 } });
    st.discardPendingMux('F9A3', 'enabled');
    assert.deepEqual(st._pendingMux, { F9A3: { 'input.zmqBuffer': 80 } });
    const full = makeState(makeDir({ enabled: 6 }));
    full.muxRunning = true;
    full.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 320, protectionLevel: 1 } });   // fits: 804 CU
    assert.throws(() => full.setService('4DB0', { deferMux: true, enabled: true }), /Capacity exceeded/);   // 804 + 66 > 864
    full.setService('42F1', { deferMux: true, enabled: false });   // frees 66 CU
    full.setService('4DB0', { deferMux: true, enabled: true });    // uses them
    assert.throws(() => full.discardPendingMux('42F1', 'enabled'), /Cannot cancel.*870 CU/);
    assert.equal(full._pendingMux['42F1'].enabled, false);
  });

  it('input type: encoder ↔ ZMQ / EDI direct waits for the restart (no encoder restarted), GStreamer ↔ VLC applied now', async () => {
    const logs = [];
    const st = makeState(makeDir(), logs);
    st.muxRunning = true;
    st.pm.spawn('svc:FBFE:audioenc', 'odr-audioenc', []);
    st.setService('FBFE', { deferMux: true, input: { mode: 'EDI' } });
    assert.equal(svc(st, 'FBFE').input.mode, 'GSTREAMER');   // the running .mux still reads the encoder
    assert.deepEqual(st.getState().pendingMux, { FBFE: { 'input.mode': 'EDI' } });
    assert.ok(!logs.some((l) => /restarting encoder/.test(l)));
    st.setService('FBFE', { deferMux: true, input: { mode: 'VLC' } });   // back to an encoder: nothing waits
    assert.equal(svc(st, 'FBFE').input.mode, 'VLC');
    assert.deepEqual(st.getState().pendingMux, {});
    st.setService('FBFE', { input: { mode: 'ZMQ' } });   // without deferMux (old clients): ignored ON AIR
    assert.equal(svc(st, 'FBFE').input.mode, 'VLC');
    st.setService('FBFE', { deferMux: true, input: { mode: 'zmq' } });
    await st.stopMux();
    assert.equal(svc(st, 'FBFE').input.mode, 'ZMQ');   // applied when the mux is off
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, input: { mode: 'EDI' } });   // ZMQ → EDI: other .mux input too
    assert.deepEqual(st.getState().pendingMux, { FBFE: { 'input.mode': 'EDI' } });
    logs.length = 0;   // direct → stream with its address: the address is saved, the encoder starts after the restart
    st.setService('FBFE', { deferMux: true, input: { mode: 'GSTREAMER', uri: 'https://example.com/live.aac' } });
    assert.equal(svc(st, 'FBFE').input.mode, 'ZMQ');
    assert.equal(svc(st, 'FBFE').input.uri, 'https://example.com/live.aac');
    assert.deepEqual(st.getState().pendingMux, { FBFE: { 'input.mode': 'GSTREAMER' } });
    assert.ok(!logs.some((l) => /input changed/.test(l)), logs.join('\n'));
    assert.ok(!st.pm.isRunning('svc:FBFE:audioenc'));
  });

  it('plannedServices: the services as they will be after the restart (SPI capacity check of index.js)', () => {
    const st = makeState(makeDir({ enabled: 1 }));
    st.muxRunning = true;
    st.setService('F9A3', { deferMux: true, enabled: true, dab: { bitrateKbps: 96 } });
    const after = st.plannedServices();
    assert.equal(after.find((s) => s.id === 'F9A3').enabled, true);
    assert.equal(after.find((s) => s.id === 'F9A3').dab.bitrateKbps, 96);
    assert.equal(svc(st, 'F9A3').enabled, false);                 // the preset itself is untouched
  });

  it('refused at save: capacity of the whole multiplex, invalid value, PI change, port of another service', () => {
    const st = makeState(makeDir({ enabled: 7 }));
    st.muxRunning = true;
    assert.throws(() => st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 384, protectionLevel: 1 } }), /Capacity exceeded/);
    assert.throws(() => st.setService('FBFE', { deferMux: true, input: { zmqBuffer: 0 } }), /ZMQ buffer/);
    assert.throws(() => st.setService('FBFE', { deferMux: true, identity: { pi: 'ABCD' } }), /PI change/);
    assert.throws(() => st.setService('FBFE', { deferMux: true, network: { ediOutputTcp: { port: 9005 } } }), /already used/);
    assert.deepEqual(st._pendingMux, {});
    assert.equal(svc(st, 'FBFE').dab.bitrateKbps, 88);
  });

  it('Stop applies them (preset saved), nothing left waiting', async () => {
    const dir = makeDir();
    const logs = [];
    const st = makeState(dir, logs);
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 96 }, identity: { ps8: 'New B', ps16: 'New B radio' } });
    st.setService('F9A3', { deferMux: true, input: { zmqBuffer: 80, zmqPrebuffering: 40 } });
    await st.stopMux();
    assert.equal(svc(st, 'FBFE').dab.bitrateKbps, 96);
    assert.equal(svc(st, 'FBFE').identity.ps8, 'New B');
    assert.equal(svc(st, 'F9A3').input.zmqBuffer, 80);
    assert.deepEqual(st.getState().pendingMux, {});
    assert.deepEqual(pendingFile(dir), {});
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'presets', 'demo.json'), 'utf8'));
    assert.equal(saved.services.find((s) => s.id === 'FBFE').dab.bitrateKbps, 96);
    assert.ok(logs.some((l) => /changes waiting for a restart applied \(stop\)/.test(l)));
  });

  it('kept across a DABcast restart: applied at load (the mux is off)', () => {
    const dir = makeDir();
    const st = makeState(dir);
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 96 } });
    const st2 = makeState(dir);
    assert.equal(svc(st2, 'FBFE').dab.bitrateKbps, 96);
    assert.deepEqual(st2.getState().pendingMux, {});
  });

  it('no longer fits when applied (capacity): previous settings kept, reported, still waiting', () => {
    const dir = makeDir({ enabled: 7 });
    fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'runtime', 'pending-mux.json'), JSON.stringify({ FBFE: { 'dab.bitrateKbps': 384, 'dab.protectionLevel': 1 }, GONE: { 'dab.bitrateKbps': 96 } }));
    const st = makeState(dir);
    assert.equal(svc(st, 'FBFE').dab.bitrateKbps, 88);
    assert.deepEqual(st._pendingMux, { FBFE: { 'dab.bitrateKbps': 384, 'dab.protectionLevel': 1 } });   // unknown service dropped
    assert.match(st.getState().lastError, /NOT applied \(load\).*capacity/);
    st.discardPendingMux('FBFE');
    assert.deepEqual(st.getState().pendingMux, {});
  });

  it('Start applies what is still waiting (mux off after a failure)', async () => {
    const st = makeState(makeDir());
    st._pendingMux = { FBFE: { 'input.zmqBuffer': 80 } };
    const start = st.startMux().catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(svc(st, 'FBFE').input.zmqBuffer, 80);
    await start;
    await st.stopMux();
  });

  it('PI change of a service OFF still saved at once; delete removes its waiting changes', () => {
    const st = makeState(makeDir());
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 96 } });
    st.setService('FBFE', { enabled: false });            // tests only: the row button does Stop → PATCH → Start
    st.muxRunning = true;
    st.deleteService('FBFE');
    assert.deepEqual(st._pendingMux, {});
  });
  it('ON AIR reorder: the new order waits (preset order unchanged), back to the on-air order = nothing waiting, applied at Stop', () => {
    const st = makeState(makeDir());
    const ids = () => [...st.preset.services].sort((a, b) => a.ui.order - b.ui.order).map((s) => s.id);
    const before = ids();
    st.muxRunning = true;
    st.reorderServices(['F9A3', 'FBFE', 'F789', 'F9C8', 'FEE8', '42F1', '4DB0']);
    assert.deepEqual(ids(), before);                       // sub_N on air unchanged (player, stats map by it)
    assert.deepEqual(st.getState().pendingMux, { F9A3: { 'ui.order': 1 }, FBFE: { 'ui.order': 2 } });
    st.reorderServices(before);
    assert.deepEqual(st.getState().pendingMux, {});
    st.reorderServices(['4DB0', 'FBFE', 'F9A3', 'F789', 'F9C8', 'FEE8', '42F1']);
    st.muxRunning = false;
    assert.equal(st._applyPendingMux('stop'), true);
    assert.deepEqual(ids(), ['4DB0', 'FBFE', 'F9A3', 'F789', 'F9C8', 'FEE8', '42F1']);
    assert.deepEqual(st.preset.services.map((s) => s.id), ids());   // array follows, as after reorderServices
  });

  it('ON AIR reorder: on-air numbers made 1…N first (same relative order); order discarded on its own; a PATCH never sets it', () => {
    const st = makeState(makeDir());
    st.preset.services.forEach((s, i) => { s.ui.order = (i + 1) * 10; });
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 96 }, ui: { order: 99 } });
    st.reorderServices(['F9A3', 'FBFE', 'F789', 'F9C8', 'FEE8', '42F1', '4DB0']);
    assert.deepEqual(st.preset.services.map((s) => s.ui.order), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(st._pendingMux, { FBFE: { 'dab.bitrateKbps': 96, 'ui.order': 2 }, F9A3: { 'ui.order': 1 } });
    st.discardPendingMux('FBFE');                          // the service's changes; its place in the new order stays
    assert.deepEqual(st._pendingMux, { FBFE: { 'ui.order': 2 }, F9A3: { 'ui.order': 1 } });
    st.setService('FBFE', { deferMux: true, dab: { bitrateKbps: 96 } });
    st.discardPendingMux(undefined, 'ui.order');           // the order only
    assert.deepEqual(st._pendingMux, { FBFE: { 'dab.bitrateKbps': 96 } });
  });
});
