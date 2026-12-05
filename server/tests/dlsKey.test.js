// JSON 'DLS key': a ready-made text of the feed sent as it is as DLS, the artist / title of the feed
// only placing the DL+ tags where they appear in it. Empty key = "Artist - Title" (previous behaviour).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';
import { buildDlPlusForText } from '../src/utils/dlplus.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoPreset = path.resolve(__dirname, 'fixtures/preset-7-services.json');
const tags = (content) => (content.match(/^DL_PLUS_TAG=.*$/gm) || []);
const payload = (content) => content.split('##### parameters } #####\n')[1];

describe('buildDlPlusForText — DL+ tags inside a free DLS text', () => {
  it('places artist (4) and title (1) where they appear, text unchanged', () => {
    const c = buildDlPlusForText({ text: 'Now on Radio X: One More Time by Daft Punk', artist: 'Daft Punk', title: 'One More Time' });
    assert.deepEqual(tags(c), ['DL_PLUS_TAG=4 33 8', 'DL_PLUS_TAG=1 16 12']);
    assert.equal(payload(c), 'Now on Radio X: One More Time by Daft Punk');
  });

  it('counts characters of the EBU Latin text (accents = 1), whatever the offset mode', () => {
    const text = 'Écoutez Zaz — Je veux';
    const bytes = buildDlPlusForText({ text, artist: 'Zaz', title: 'Je veux' });
    assert.deepEqual(tags(bytes), ['DL_PLUS_TAG=4 8 2', 'DL_PLUS_TAG=1 14 6']);   // odr-padenc: É, — = 1 byte each
    const chars = buildDlPlusForText({ text, artist: 'Zaz', title: 'Je veux', offsetMode: 'chars' });
    assert.deepEqual(tags(chars), ['DL_PLUS_TAG=4 8 2', 'DL_PLUS_TAG=1 14 6']);
  });

  it('finds a name written in another case, and says what it tagged as written in the text', () => {
    const found = {};
    const c = buildDlPlusForText({ text: 'DAFT PUNK - one more time', artist: 'Daft Punk', title: 'One More Time', found });
    assert.deepEqual(tags(c), ['DL_PLUS_TAG=4 0 8', 'DL_PLUS_TAG=1 12 12']);
    assert.deepEqual(found, { artist: 'DAFT PUNK', title: 'one more time' });
    const none = {};
    buildDlPlusForText({ text: 'Get Lucky', artist: 'Daft Punk', title: 'Get Lucky', found: none });
    assert.deepEqual(none, { artist: '', title: 'Get Lucky' });
  });

  it('tags only what is in the text; nothing found = null (plain DLS)', () => {
    assert.deepEqual(tags(buildDlPlusForText({ text: 'The Morning show: Get Lucky', artist: 'Daft Punk', title: 'Get Lucky' })), ['DL_PLUS_TAG=1 18 8']);
    assert.equal(buildDlPlusForText({ text: 'The Morning show with Paul', artist: 'Daft Punk', title: 'Get Lucky' }), null);
  });

  it('never invents tags from " - " in a free text', () => {
    assert.equal(buildDlPlusForText({ text: 'The Morning - with Paul', artist: '', title: '' }), null);
  });

  it('a name cut by the length limit gets no tag', () => {
    const text = `${'x'.repeat(120)} Daft Punk`;
    const c = buildDlPlusForText({ text, artist: 'Daft Punk', title: 'x' });
    assert.ok(!tags(c).some((t) => t.startsWith('DL_PLUS_TAG=4')));
    assert.equal(Buffer.byteLength(payload(c)), 128);
  });

  it('artist and title never share the same place', () => {
    const c = buildDlPlusForText({ text: 'Toto by Toto', artist: 'Toto', title: 'Toto' });
    assert.deepEqual(tags(c), ['DL_PLUS_TAG=4 8 3', 'DL_PLUS_TAG=1 0 3']);
  });
});

describe('metadata loop — JSON DLS key', () => {
  function setup(metadata) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-dlskey-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    state.muxRunning = true;
    state.preset.services.forEach((s, i) => { s.enabled = i === 0; });
    const svc = state.preset.services[0];
    svc.dlplus = { enabled: true, offsetMode: 'bytes', maxLen: 128 };
    Object.assign(svc.metadata, { mode: 'JSON', url: 'http://api.invalid/now', artistKey: 'now.artist', titleKey: 'now.title', slsKey: 'now.cover',
      startKey: '', durationKey: '', defaultDls: 'Station name', defaultDlsAllowed: true, intervalSec: 10, ...metadata });
    state._downloadImage = async () => false;   // no network in tests
    const rt = state.serviceRuntime.get(svc.id);
    const tick = async () => { rt.lastMetaUpdateMs = 0; await state._updateMetadata(); };
    const file = () => fs.readFileSync(state._getDlsRuntimePath(svc), 'utf8');
    return { state, svc, rt, tick, file, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }

  it('sends the text of the DLS key as it is, DL+ tags on the artist / title found in it', async () => {
    const t = setup({ dlsKey: 'now.text' });
    let api = { now: { text: 'On air: Get Lucky by Daft Punk', artist: 'Daft Punk', title: 'Get Lucky' } };
    t.state._fetchText = async () => JSON.stringify(api);
    await t.tick();
    assert.equal(t.rt.currentDls, 'On air: Get Lucky by Daft Punk');
    assert.deepEqual(tags(t.file()), ['DL_PLUS_TAG=4 21 8', 'DL_PLUS_TAG=1 8 8']);
    assert.equal(payload(t.file()), 'On air: Get Lucky by Daft Punk');
    assert.equal(t.rt.dlplusActive, true);
    assert.deepEqual(t.rt.dlplusTags, { artist: 'Daft Punk', title: 'Get Lucky' });   // shown by the UI
    assert.match(t.rt.metaStatus.msg, /DLS ✓ · artist ✓ · title ✓/);

    api = { now: { text: 'The Morning - with Paul' } };   // free text, no artist / title: plain DLS
    await t.tick();
    assert.equal(t.file(), 'The Morning - with Paul');
    assert.equal(t.rt.dlplusActive, false);
    assert.equal(t.rt.dlplusTags, null);
    t.done();
  });

  it('empty text under the DLS key → "Artist - Title" as before', async () => {
    const t = setup({ dlsKey: 'now.text' });
    t.state._fetchText = async () => JSON.stringify({ now: { text: '', artist: 'Daft Punk', title: 'Get Lucky' } });
    await t.tick();
    assert.equal(t.rt.currentDls, 'Daft Punk - Get Lucky');
    assert.deepEqual(tags(t.file()), ['DL_PLUS_TAG=4 0 8', 'DL_PLUS_TAG=1 12 8']);
    t.done();
  });

  it('no DLS key (old presets) → unchanged behaviour', async () => {
    const t = setup({});
    t.state._fetchText = async () => JSON.stringify({ now: { text: 'ignored', artist: 'Daft Punk', title: 'Get Lucky' } });
    await t.tick();
    assert.equal(t.rt.currentDls, 'Daft Punk - Get Lucky');
    assert.equal(t.rt.dlplusTags, null);   // "Artist - Title": the UI splits the DLS as before
    assert.match(t.rt.metaStatus.msg, /^JSON: artist ✓/);
    t.done();
  });

  it('DL+ turned off → the text alone, no tags', async () => {
    const t = setup({ dlsKey: 'now.text' });
    t.svc.dlplus.enabled = false;
    t.state._fetchText = async () => JSON.stringify({ now: { text: 'On air: Get Lucky by Daft Punk', artist: 'Daft Punk', title: 'Get Lucky' } });
    await t.tick();
    assert.equal(t.file(), 'On air: Get Lucky by Daft Punk');
    t.done();
  });
});
