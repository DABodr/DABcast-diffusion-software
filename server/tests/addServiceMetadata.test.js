// addService() must keep the metadata / watchdog settings sent by the service dialog
// (they used to be replaced by hard-coded defaults: the service had to be saved twice)
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';

describe('addService — metadata and watchdog of the dialog', () => {
  let dir, state;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-addsvc-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'presets', 'demo.json'), JSON.stringify({ id: 'demo', name: 'demo', services: [] }));
    state = new AppState({
      settings: structuredClone(DEFAULT_SETTINGS),
      dataDir: dir,
      logger: { line() {} },
      processManager: { isRunning: () => false },
    });
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps the metadata and watchdog sent at creation', () => {
    const svc = state.addService({
      identity: { pi: '0xF1A1', ps8: 'META' },
      input: { mode: 'GSTREAMER', uri: 'http://example.invalid/a' },
      watchdog: { enabled: true, silenceThresholdSec: 25, switchToBackupOnSilence: false, returnToMainAfterSec: 0 },
      metadata: {
        mode: 'JSON',
        url: 'http://example.invalid/now.json',
        intervalSec: 20,
        artistKey: 'now.artist',
        titleKey: 'now.title',
        slsKey: 'now.cover',
        defaultDls: 'Hello',
        slsUrl: 'http://example.invalid/logo.png',
        trackMaxMin: 6,
        logoEverySec: 30,
        dlsIncluded: true,
        defaultDlsAllowed: false
      }
    });
    const m = svc.metadata;
    assert.equal(m.mode, 'JSON');
    assert.equal(m.url, 'http://example.invalid/now.json');
    assert.equal(m.intervalSec, 20);
    assert.equal(m.artistKey, 'now.artist');
    assert.equal(m.titleKey, 'now.title');
    assert.equal(m.slsKey, 'now.cover');
    assert.equal(m.defaultDls, 'Hello');
    assert.equal(m.slsUrl, 'http://example.invalid/logo.png');
    assert.equal(m.trackMaxMin, 6);
    assert.equal(m.logoEverySec, 30);
    assert.equal(m.dlsIncluded, true);
    assert.equal(m.defaultDlsAllowed, false);
    assert.equal(m.defaultSlsAllowed, true);          // not sent: default kept
    assert.equal(svc.watchdog.silenceThresholdSec, 25);
    assert.equal(svc.watchdog.warningThresholdSec, 5);  // not sent: default kept
    assert.equal(svc.watchdog.switchToBackupOnSilence, false);
    assert.equal(svc.watchdog.returnToMainAfterSec, 0);
    // saved in the preset too
    const saved = state.preset.services.find((s) => s.id === svc.id);
    assert.equal(saved.metadata.mode, 'JSON');
    assert.equal(saved.watchdog.silenceThresholdSec, 25);
  });

  it('keeps the DL+ choice sent at creation (default: on)', () => {
    const off = state.addService({ identity: { pi: '0xF1A3', ps8: 'NODLP' }, dlplus: { enabled: false } });
    assert.equal(off.dlplus.enabled, false);
    assert.equal(state.preset.services.find((s) => s.id === off.id).dlplus.enabled, false);
    const dflt = state.addService({ identity: { pi: '0xF1A4', ps8: 'DLP' } });
    assert.equal(dflt.dlplus.enabled, true);
  });

  it('keeps the previous defaults when nothing is sent', () => {
    const svc = state.addService({ identity: { pi: '0xF1A2', ps8: 'EMPTY' } });
    assert.deepEqual(svc.watchdog, {
      enabled: true, silenceThresholdSec: 10, warningThresholdSec: 5,
      switchToBackupOnSilence: true, returnToMainAfterSec: 60
    });
    assert.deepEqual(svc.metadata, {
      mode: 'NONE', intervalSec: 10, url: null, artistKey: 'artist', titleKey: 'title', slsKey: 'slide',
      defaultDls: '', slsUrl: null, slsBackColor: '', slsFontColor: '',
      defaultDlsAllowed: true, defaultSlsAllowed: true, dlsIncluded: false
    });
  });
});
