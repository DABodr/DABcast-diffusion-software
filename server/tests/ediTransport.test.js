// EDI direct input transport (input.ediTransport): 'udp' by default (old presets), 'tcp' kept at load,
// set by setService while the mux is stopped, locked ON AIR (it changes the .mux) like the buffers.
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

describe('input.ediTransport', () => {
  let dir, state;
  const make = () => new AppState({
    settings: structuredClone(DEFAULT_SETTINGS),
    dataDir: dir,
    logger: { line() {} },
    processManager: { isRunning: () => false },
  });

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-editr-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    state = make();
    state._switchServiceUri = async () => {};
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('presets without the field stay UDP (absent = udp in muxBuilder)', () => {
    for (const s of state.preset.services) assert.notEqual(s.input.ediTransport, 'tcp');
    assert.equal(state._applyDefaults({ input: { mode: 'EDI' } }).input.ediTransport, 'udp');
  });

  it('setService sets tcp while stopped, ignores unknown values', () => {
    state.muxRunning = false;
    const id = state.preset.services[0].id;
    assert.equal(state.setService(id, { input: { mode: 'EDI', ediTransport: 'tcp' } }).input.ediTransport, 'tcp');
    assert.equal(state.setService(id, { input: { ediTransport: 'sctp' } }).input.ediTransport, 'tcp');
  });

  it('is kept when the preset is loaded again', () => {
    const id = state.preset.services[0].id;
    const again = make();
    assert.equal(again.preset.services.find((s) => s.id === id).input.ediTransport, 'tcp');
  });

  it('is locked while ON AIR', () => {
    state._initRuntime();
    state.muxRunning = true;
    const id = state.preset.services[0].id;
    assert.equal(state.setService(id, { input: { ediTransport: 'udp' } }).input.ediTransport, 'tcp');
    state.muxRunning = false;
  });
});
