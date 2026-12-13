// Service linking (svc.linking): validation, .mux lines (FIG 0/6, 0/21, 0/24), changes waiting ON AIR, LSN unique.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeLinking, validateService } from '../src/odr/validate.js';
import { buildMuxConfig, buildLinkingLines } from '../src/odr/muxBuilder.js';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';

const fixture = () => JSON.parse(fs.readFileSync(new URL('./fixtures/preset-7-services.json', import.meta.url)));

describe('normalizeLinking', () => {
  it('nothing declared → null (absent from the preset)', () => {
    assert.equal(normalizeLinking(undefined), null);
    assert.equal(normalizeLinking({ enabled: false, fm: [], dab: [] }), null);
  });

  it('normalizes PI / SId / EId, frequencies (dot, comma, French decimal comma), LSN', () => {
    const errors = [];
    const l = normalizeLinking({ enabled: true, hard: false, lsn: '0x12', fm: [{ pi: 'f201', freqs: '98,5; 101,2 98.5' }],
      dab: [{ sid: 'f4f4', eid: '4fff', channel: '11D' }] }, errors);
    assert.deepEqual(errors, []);
    assert.deepEqual(l, { enabled: true, hard: false, lsn: 18, fm: [{ pi: '0xF201', freqs: [98.5, 101.2] }],
      dab: [{ sid: '0xF4F4', eid: '0x4FFF', channel: '11D' }] });
    assert.deepEqual(normalizeLinking({ enabled: true, lsn: 1, fm: [{ pi: 'F201', freqs: '98.5,101.2' }] }).fm[0].freqs, [98.5, 101.2]);
  });

  it('refuses bad values', () => {
    const errs = (l) => { const e = []; normalizeLinking(l, e); return e; };
    assert.ok(errs({ enabled: true, lsn: 1, fm: [], dab: [] }).length);                       // on without any link
    assert.ok(errs({ enabled: true, lsn: 5000, fm: [{ pi: 'F201' }] }).length);                // LSN out of range
    assert.ok(errs({ enabled: true, lsn: 1, fm: [{ pi: 'XYZ' }] }).length);                    // bad PI
    assert.ok(errs({ enabled: true, lsn: 1, fm: [{ pi: 'F201', freqs: '80.0' }] }).length);    // out of the FM band
    assert.ok(errs({ enabled: true, lsn: 1, dab: [{ sid: 'F201', eid: 'F001', channel: '99Z' }] }).length);
    assert.ok(errs({ enabled: true, lsn: 1, fm: [{ pi: 'F201' }, { pi: '0xf201' }] }).length); // duplicate
  });

  it('validateService keeps a valid linking and drops an empty one', () => {
    const svc = fixture().services[0];
    const ok = validateService({ ...svc, linking: { enabled: true, lsn: 7, fm: [{ pi: 'FBFE', freqs: '98.5' }] } }, [88]);
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.normalized.linking.lsn, 7);
    const none = validateService({ ...svc, linking: { enabled: false } }, [88]);
    assert.equal(none.normalized.linking, undefined);
  });
});

const muxConfig = (services) => ({
  settings: structuredClone(DEFAULT_SETTINGS),
  preset: { services },
});

describe('buildLinkingLines / .mux', () => {
  it('without linking the .mux is unchanged (no linking / frequency_information / other-services block)', () => {
    const p = fixture();
    const before = buildMuxConfig(muxConfig(p.services));
    const off = p.services.map((s) => ({ ...s, linking: { enabled: false, lsn: 1, fm: [{ pi: '0xF201', freqs: [98.5] }], dab: [] } }));
    assert.equal(buildMuxConfig(muxConfig(off)), before);
    assert.ok(!/linking \{|frequency_information|other-services/.test(before));
  });

  it('writes the set, FM / DAB frequencies and other ensembles', () => {
    const svc = { id: 'FBFE', identity: { serviceIdHex: '0xFBFE' },
      linking: { enabled: true, hard: true, lsn: 0x2A, fm: [{ pi: '0xFBFE', freqs: [98.5, 101.2] }],
        dab: [{ sid: '0xFBFE', eid: '0x4FFF', channel: '11D' }, { sid: '0xF4F4', eid: '0x4FFF', channel: '' }] } };
    const text = buildLinkingLines([{ id: 'X' }, svc], '0xF408').join('\n');
    assert.match(text, /set_srv_2 \{\n\s+lsn 0x2A\n\s+hard true\n\s+active true\n\s+international false\n\s+keyservice srv_2/);
    assert.match(text, /fm_1 \{\n\s+type fm\n\s+id 0xFBFE/);
    assert.match(text, /dab_2 \{\n\s+type dab\n\s+id 0xF4F4/);
    assert.match(text, /fi_dab_4FFF \{\n\s+oe true\n\s+range_modulation dab\n\s+eid 0x4FFF[\s\S]*frequency 222\.064/);
    assert.match(text, /fi_fm_FBFE \{[\s\S]*frequencies "98\.5 101\.2"/);
    assert.match(text, /os_FBFE \{\n\s+id 0xFBFE\n\s+other_ensembles "0xF408,0x4FFF"/);
    assert.match(text, /os_F4F4 \{\n\s+id 0xF4F4\n\s+other_ensembles "0x4FFF"/);
    assert.ok(text.indexOf('os_FBFE') < text.indexOf('os_F4F4'));
  });

  it('services OFF are left out (same sub_N / srv_N order as the .mux)', () => {
    const p = fixture();
    p.services[0].enabled = false;
    p.services[1].linking = { enabled: true, hard: false, lsn: 3, fm: [{ pi: '0xF9A3', freqs: [] }], dab: [] };
    const mux = buildMuxConfig(muxConfig(p.services));
    const order = [...p.services].filter((s) => s.enabled !== false).sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0));
    const n = order.findIndex((s) => s.id === 'F9A3') + 1;
    assert.match(mux, new RegExp(`keyservice srv_${n}\\n`));
    assert.ok(!mux.includes('frequency_information'));   // no frequency given
  });
});

function fakePm() {
  const procs = new Map();
  return { procs, binaryExists: () => true, isRunning: (k) => procs.has(k), spawn(k, b, a, o = {}) { procs.set(k, { o }); },
    async stop(k) { procs.delete(k); }, async stopAll() { procs.clear(); } };
}
function makeState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-linking-'));
  fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
  const p = fixture(); p.services.forEach((s, i) => { s.enabled = i < 2; });
  fs.writeFileSync(path.join(dir, 'presets', 'demo.json'), JSON.stringify(p));
  const settings = structuredClone(DEFAULT_SETTINGS); settings.dabmux.txMode = 'EASYDAB';
  return new AppState({ settings, dataDir: dir, logger: { line() {} }, processManager: fakePm() });
}
const LINK = { enabled: true, hard: false, lsn: 9, fm: [{ pi: 'FBFE', freqs: '98.5' }], dab: [] };

describe('linking in the app state', () => {
  it('off air: saved in the preset (normalized); null removes it', () => {
    const st = makeState();
    st.setService('FBFE', { linking: LINK });
    assert.deepEqual(st.preset.services[0].linking.fm, [{ pi: '0xFBFE', freqs: [98.5] }]);
    st.setService('FBFE', { linking: null });
    assert.equal(st.preset.services[0].linking, undefined);
  });

  it('LSN must be unique among the services with linking on', () => {
    const st = makeState();
    st.setService('FBFE', { linking: LINK });
    assert.throws(() => st.setService('F9A3', { linking: { ...LINK, fm: [{ pi: 'F9A3' }] } }), /LSN 9 is already used/);
  });

  it('ON AIR with deferMux: waits for the restart, applied at Stop', () => {
    const st = makeState();
    st.muxRunning = true;
    st.setService('FBFE', { deferMux: true, linking: LINK });
    assert.equal(st.preset.services[0].linking, undefined);
    assert.equal(st.getState().pendingMux.FBFE.linking.lsn, 9);
    st.muxRunning = false;
    st._applyPendingMux('test');
    assert.equal(st.preset.services[0].linking.lsn, 9);
  });
});
