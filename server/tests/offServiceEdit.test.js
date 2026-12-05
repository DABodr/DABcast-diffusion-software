// Editing a service that is OFF while ON AIR: it is not in the .mux and has no encoder, so the
// fields normally locked ON AIR (identity, bitrate, protection, port…) are saved without a restart.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoPreset = path.resolve(__dirname, 'fixtures/preset-7-services.json');

describe('setService — OFF service edited while ON AIR', () => {
  let dir, state, running;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-offedit-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    running = new Set();
    state = new AppState({
      settings: structuredClone(DEFAULT_SETTINGS),
      dataDir: dir,
      logger: { line() {} },
      processManager: { isRunning: (k) => running.has(k) },
    });
    state._switchServiceUri = async () => {}; // never spawn anything in tests
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const otherBitrate = (b) => (b === 96 ? 128 : 96);

  it('saves bitrate, protection and names of an OFF service', () => {
    state.muxRunning = false;
    const id = state.preset.services[1].id;
    state.setService(id, { enabled: false });
    state._initRuntime();
    state.muxRunning = true;
    const svc = state.preset.services[1];
    const bitrate = otherBitrate(svc.dab.bitrateKbps);
    const out = state.setService(id, { dab: { bitrateKbps: bitrate, protectionLevel: 2 }, identity: { ps8: 'OFFTEST', ps16: 'OFF TEST LONG' } });
    assert.equal(out.dab.bitrateKbps, bitrate);
    assert.equal(out.dab.protectionLevel, 2);
    assert.equal(out.identity.ps8, 'OFFTEST');
    assert.equal(out.enabled, false);
    assert.equal(state.serviceRuntime.get(id).pendingRestart, undefined);   // nothing of it on air
  });

  it('still locks those fields for a service that is ON', () => {
    state.muxRunning = true;
    const svc = state.preset.services[0];
    assert.notEqual(svc.enabled, false);
    const before = svc.dab.bitrateKbps;
    const out = state.setService(svc.id, { dab: { bitrateKbps: otherBitrate(before) } });
    assert.equal(out.dab.bitrateKbps, before);
  });

  it('locks them when the same patch turns the service ON', () => {
    state.muxRunning = true;
    const svc = state.preset.services[1];
    const before = svc.dab.bitrateKbps;
    const out = state.setService(svc.id, { enabled: true, dab: { bitrateKbps: otherBitrate(before) } });
    assert.equal(out.dab.bitrateKbps, before);
    state.muxRunning = false;
    state.setService(svc.id, { enabled: false });
  });

  it('locks them while an encoder of the OFF service is still running', () => {
    state.muxRunning = true;
    const svc = state.preset.services[1];
    running.add(`svc:${svc.id}:audioenc`);
    const before = svc.dab.bitrateKbps;
    const out = state.setService(svc.id, { dab: { bitrateKbps: otherBitrate(before) } });
    assert.equal(out.dab.bitrateKbps, before);
    running.clear();
  });
});
