// Two services of a multiplex cannot take the same name (PS8 / PS16); twins already there stay editable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';

function make(edit = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-names-'));
  fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
  const preset = JSON.parse(fs.readFileSync(new URL('./fixtures/preset-7-services.json', import.meta.url)));
  preset.services.forEach((s, i) => { s.identity.ps8 = `RADIO ${i + 1}`; s.identity.ps16 = ''; });
  edit(preset.services);
  fs.writeFileSync(path.join(dir, 'presets', 'demo.json'), JSON.stringify(preset));
  const st = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
  return { st, ids: st.preset.services.map((s) => s.id) };
}
const used = /already used by service/;

describe('service names: no twins in a multiplex', () => {
  it('edit, add and import refuse a name already used (case ignored); its own name is accepted', () => {
    const { st, ids } = make();
    assert.throws(() => st.setService(ids[1], { identity: { ps8: 'radio 1' } }), used);
    st.setService(ids[1], { identity: { ps8: 'RADIO 2' } });
    st.setService(ids[1], { identity: { ps8: 'OTHER' } });
    const n = st.preset.services.length;
    assert.throws(() => st.addService({ identity: { pi: 'F0A1', ps8: 'OTHER' } }), used);
    assert.throws(() => st.upsertService({ ...structuredClone(st.preset.services[1]), id: 'F0A2' }), used);
    assert.equal(st.preset.services.length, n);
  });
  it('same PS16 refused, two empty PS16 accepted', () => {
    const { st, ids } = make((s) => { s[0].identity.ps16 = 'RADIO 1 FRANCE'; });
    assert.throws(() => st.setService(ids[1], { identity: { ps8: 'RADIO', ps16: 'RADIO 1 FRANCE' } }), used);
    st.setService(ids[2], { identity: { ps8: 'THIRD', ps16: '' } });
  });
  it('ON AIR: refused before anything reaches odr-dabmux, and against a name waiting for a restart', async () => {
    const { st, ids } = make();
    st.muxRunning = true;
    await assert.rejects(st.applyLiveIdentity(ids[1], { identity: { ps8: 'RADIO 1' } }), used);
    st.setService(ids[0], { deferMux: true, identity: { ps8: 'SOON' } });
    assert.throws(() => st.setService(ids[1], { deferMux: true, identity: { ps8: 'SOON' } }), used);
  });
  it('a multiplex that already has twins loads, and the twins stay editable', () => {
    const { st, ids } = make((s) => { s[1].identity.ps8 = s[0].identity.ps8; });
    st.setService(ids[1], { identity: { ps8: 'RADIO 1' }, audio: { gainDb: 2 } });
    assert.equal(st.preset.services[1].audio.gainDb, 2);
  });
});
