// Tests for the metadata loop: mode NONE vs 'Show default DLS', refresh periods, edits applied
// immediately, ZMQ/EDI direct inputs skipped. No network: JSON services have no URL here.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encoderErrorLine, dabmuxErrorLine } from '../src/appState.js';
import { AppState, META_JSON_TIMEOUT_MS, parseTimeMs, parseDurationMs, durationUnitOf, trackEndMs, TRACK_END_GRACE_MS, classifyItemType, findNearTitle } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoPreset = path.resolve(__dirname, 'fixtures/preset-7-services.json');

describe('metadata loop', () => {
  let dir, state;
  const svc = (i) => state.preset.services[i];
  const rt = (s) => state.serviceRuntime.get(s.id);
  const dlsFile = (s) => fs.readFileSync(state._getDlsRuntimePath(s), 'utf8');

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-meta-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    state = new AppState({
      settings: structuredClone(DEFAULT_SETTINGS),
      dataDir: dir,
      logger: { line() {} },
      processManager: { isRunning: () => false },
    });
    state._initRuntime();
    state.muxRunning = true;
    // only the services used below take part, all other ones are switched off
    state.preset.services.forEach((s, i) => { s.enabled = i < 3; });
    Object.assign(svc(0).metadata, { mode: 'NONE', defaultDls: 'Manual text', defaultDlsAllowed: true, intervalSec: 300 });
    Object.assign(svc(1).metadata, { mode: 'STREAM', defaultDls: 'Stream fallback', defaultDlsAllowed: true, intervalSec: 300 });
    Object.assign(svc(2).metadata, { mode: 'JSON', url: null, defaultDls: 'Json fallback', defaultDlsAllowed: true, intervalSec: 300 });
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('mode NONE sends the manual text', async () => {
    await state._updateMetadata();
    assert.equal(rt(svc(0)).currentDls, 'Manual text');
  });

  it("mode NONE respects 'Show default DLS = No' (no text coming back on the next tick)", async () => {
    svc(0).metadata.defaultDlsAllowed = false;
    rt(svc(0)).lastMetaUpdateMs = 0;
    await state._updateMetadata();
    assert.equal(rt(svc(0)).currentDls, '');
    assert.equal(dlsFile(svc(0)), '');
    svc(0).metadata.defaultDlsAllowed = true;
  });

  it("STREAM / NONE refresh every 5 s whatever the hidden 'Refresh (sec)'; JSON keeps it", async () => {
    const past = Date.now() - 6000;
    for (const i of [0, 1, 2]) rt(svc(i)).lastMetaUpdateMs = past;
    await state._updateMetadata();
    assert.notEqual(rt(svc(0)).lastMetaUpdateMs, past, 'NONE refreshed after 6 s');
    assert.notEqual(rt(svc(1)).lastMetaUpdateMs, past, 'STREAM refreshed after 6 s');
    assert.equal(rt(svc(2)).lastMetaUpdateMs, past, 'JSON waits for its 300 s');
  });

  it('a metadata edit is applied at the next tick, not after the interval', async () => {
    rt(svc(2)).lastMetaUpdateMs = Date.now();
    state.setService(svc(2).id, { metadata: { defaultDls: 'New fallback' } });
    assert.equal(rt(svc(2)).lastMetaUpdateMs, 0);
    await state._updateMetadata();
    assert.equal(rt(svc(2)).currentDls, 'New fallback');
  });

  it('ZMQ/EDI direct inputs are skipped (their DLS comes from the remote encoder)', async () => {
    svc(1).input.mode = 'EDI';
    rt(svc(1)).lastMetaUpdateMs = 0;
    rt(svc(1)).currentDls = 'untouched';
    await state._updateMetadata();
    assert.equal(rt(svc(1)).lastMetaUpdateMs, 0);
    assert.equal(rt(svc(1)).currentDls, 'untouched');
    svc(1).input.mode = 'GSTREAMER';
  });
});

describe('on-air slides (cover has priority over the logos)', () => {
  let dir, state, svc, slideDir, airDir;
  // on-air names carry a version (cover__v<mtime><size>.jpg): compared by their slide/ name
  const air = () => fs.readdirSync(airDir).map((f) => f.replace(/__v[0-9a-z]+(?=\.[^.]+$)/, '')).sort();
  const put = (name, bytes) => fs.writeFileSync(path.join(slideDir, name), Buffer.alloc(bytes, 7));

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-air-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    state = new AppState({
      settings: structuredClone(DEFAULT_SETTINGS),
      dataDir: dir,
      logger: { line() {} },
      processManager: { isRunning: () => false },
    });
    state._initRuntime();
    svc = state.preset.services[0];
    const mot = state._resolveMotDir(svc);
    slideDir = path.resolve(mot, svc.pad?.slideDir || 'slide');
    airDir = path.resolve(mot, 'air');
    fs.mkdirSync(slideDir, { recursive: true });
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('without cover, the logos rotate (all images of slide/)', () => {
    put('logo.jpg', 7000);
    put('logo_1.jpg', 5000);
    fs.writeFileSync(path.join(slideDir, 'notes.txt'), 'not an image');
    assert.equal(state._syncAirSlides(svc), airDir);
    assert.deepEqual(air(), ['logo.jpg', 'logo_1.jpg']);
    assert.deepEqual(state.serviceRuntime.get(svc.id).airSlides.sort(), ['logo.jpg', 'logo_1.jpg']);
  });

  it('with a track cover, only the cover is on air', () => {
    put('cover.jpg', 20000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg']);
    assert.deepEqual(state.serviceRuntime.get(svc.id).airSlides, ['cover.jpg']);
    const vers = state.serviceRuntime.get(svc.id).airSlideVersions;   // page thumbnails: same version as on air
    assert.deepEqual(Object.keys(vers), ['cover.jpg']);
    assert.ok(fs.readdirSync(airDir).includes(`cover__v${vers['cover.jpg']}.jpg`));
  });

  it('a new cover (next track) replaces the on-air copy, under a NEW file name', () => {
    const before = fs.readdirSync(airDir);
    put('cover.jpg', 18000);
    fs.utimesSync(path.join(slideDir, 'cover.jpg'), new Date(), new Date(Date.now() + 5000));   // a later version
    state._syncAirSlides(svc);
    const after = fs.readdirSync(airDir);
    assert.equal(after.length, 1);
    assert.match(after[0], /^cover__v[0-9a-z]+\.jpg$/);
    assert.equal(fs.statSync(path.join(airDir, after[0])).size, 18000);
    // odr-padenc fingerprints files at scan time and reads them later: a new version must never reuse
    // the name of the previous one, or it is sent with the previous MOT TransportId (garbled slides)
    assert.ok(!before.includes(after[0]), 'old version removed, new one under another name');
  });

  it('an unchanged slide keeps its on-air file (no new TransportId for the same picture)', () => {
    const before = fs.readdirSync(airDir);
    state._syncAirSlides(svc);
    assert.deepEqual(fs.readdirSync(airDir), before);
  });

  it('cover removed (no cover for this track) → logos back on air', () => {
    fs.unlinkSync(path.join(slideDir, 'cover.jpg'));
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg', 'logo_1.jpg']);
    assert.equal(fs.readdirSync(path.dirname(airDir)).filter((f) => f.startsWith('.air_')).length, 0, 'no temp file left');
  });

  it('on error, falls back to slide/ (previous behaviour)', () => {
    fs.rmSync(slideDir, { recursive: true, force: true });
    assert.equal(state._syncAirSlides(svc), slideDir);
  });
});

describe('end of track (no cover / title stuck on air during ads)', () => {
  const now = Date.UTC(2026, 10, 11, 22, 0, 0);

  it('parses start times: epoch ms, epoch s, ISO date; ignores future / stale / garbage', () => {
    assert.equal(parseTimeMs(now - 60000, now), now - 60000);
    assert.equal(parseTimeMs(String((now - 60000) / 1000), now), now - 60000);
    assert.equal(parseTimeMs(new Date(now - 60000).toISOString(), now), now - 60000);
    assert.equal(parseTimeMs(now + 3600000, now), null);
    assert.equal(parseTimeMs(now - 2 * 86400000, now), null);
    assert.equal(parseTimeMs('soon', now), null);
    assert.equal(parseTimeMs('', now), null);
  });

  it('parses durations: seconds, milliseconds, mm:ss, hh:mm:ss', () => {
    assert.equal(parseDurationMs('215'), 215000);
    assert.equal(parseDurationMs(215000), 215000);
    assert.equal(parseDurationMs('3:35'), 215000);
    assert.equal(parseDurationMs('1:02:03'), 3723000);
    assert.equal(parseDurationMs('0'), null);
    assert.equal(parseDurationMs(''), null);
  });

  it('duration unit from the field name wins over the > 3600 guess (radiofg.com durationInSeconds)', () => {
    assert.equal(durationUnitOf('durationInSeconds'), 's');
    assert.equal(durationUnitOf('now.duration_seconds'), 's');
    assert.equal(durationUnitOf('duration_ms'), 'ms');
    assert.equal(durationUnitOf('durationMs'), 'ms');
    assert.equal(durationUnitOf('duration'), null);
    assert.equal(durationUnitOf(undefined), null);
    assert.equal(parseDurationMs('3651', 's'), 3651000);   // 1 h show, was read as 3.651 s
    assert.equal(parseDurationMs('2500', 'ms'), 2500);
    assert.equal(parseDurationMs('3651'), 3651);            // no unit: previous guess unchanged
    const fg = { durationInSeconds: '3651', artist: 'CLUB FG SUR FG DANCE', origin: 'mds', custom: 'true', mdsId: '5219556700582842484', title: 'NIKI BELUCCI', type: 'song' };
    const d = findNearTitle(fg, 'title', 'duration', true);
    assert.deepEqual(d, { key: 'durationInSeconds', value: '3651' });
    const end = trackEndMs({ firstSeenMs: now, durationMs: parseDurationMs(d.value, durationUnitOf(d.key)), itemType: 'song', maxMin: 8 });
    assert.equal(end, now + 3651000 + TRACK_END_GRACE_MS);   // not over after ~20 s any more
    assert.equal(findNearTitle(fg, 'title', 'duration'), '3651');   // without withKey: the value, as before
  });

  it('duration known → start + duration (+grace), for any item (a 2 h show keeps its logo 2 h)', () => {
    assert.equal(trackEndMs({ startMs: now, durationMs: 200000 }), now + 200000 + TRACK_END_GRACE_MS);
    assert.equal(trackEndMs({ startMs: now, durationMs: 7200000, itemType: 'other' }), now + 7200000 + TRACK_END_GRACE_MS);
    assert.equal(trackEndMs({ firstSeenMs: now, durationMs: 200000 }), now + 200000 + TRACK_END_GRACE_MS);
  });

  it('no duration: song capped (0 = never), ad over at once, show / unknown never cut', () => {
    assert.equal(trackEndMs({ startMs: now, itemType: 'song', maxMin: 8 }), now + 8 * 60000);
    assert.equal(trackEndMs({ startMs: now, itemType: 'song', maxMin: 0 }), null);
    assert.equal(trackEndMs({ firstSeenMs: now, itemType: 'ad' }), now);
    assert.equal(trackEndMs({ startMs: now, itemType: 'other' }), null);
    assert.equal(trackEndMs({ startMs: now, itemType: null }), null);
  });

  it('classifies item types (song / ad / other)', () => {
    for (const t of ['song', 'Music', 'track', 'Titel']) assert.equal(classifyItemType(t), 'song', t);
    for (const t of ['ad', 'Advertisement', 'commercial', 'Werbung', 'jingle', 'promo', 'PUB']) assert.equal(classifyItemType(t), 'ad', t);
    for (const t of ['show', 'moderation', 'news', 'talk', 'programme']) assert.equal(classifyItemType(t), 'other', t);
    assert.equal(classifyItemType(''), null);
    assert.equal(classifyItemType(null), null);
  });

  it('finds start / duration / type next to the title (RTL-like and flat APIs)', () => {
    const rtl = [{ name: 'x' }, { name: 'ukw', playHistories: [{ start: 1794436424000, track: { title: 'Sugar', artist: 'Robin Schulz', type: 'song', creationTime: 1 } }] }];
    const key = '1.playHistories.0.track.title';
    assert.equal(findNearTitle(rtl, key, 'type'), 'song');
    assert.equal(findNearTitle(rtl, key, 'start'), 1794436424000);
    assert.equal(findNearTitle(rtl, key, 'duration'), null);
    const flat = { now: { title: 'T', artist: 'A', Duration: '3:35', played_at: '2026-11-11T21:58:00Z' } };
    assert.equal(findNearTitle(flat, 'now.title', 'duration'), '3:35');
    assert.equal(findNearTitle(flat, 'now.title', 'start'), '2026-11-11T21:58:00Z');
  });

  it('JSON URL read with the long timeout: an API slow to connect (3 s) still answers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-slowjson-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    state.muxRunning = true;
    state.preset.services.forEach((s, i) => { s.enabled = i === 0; });
    const svc = state.preset.services[0];
    Object.assign(svc.metadata, { mode: 'JSON', url: 'http://api.invalid/now', artistKey: 'artist', titleKey: 'title', slsKey: '', defaultDls: 'Station', defaultDlsAllowed: true, intervalSec: 10 });
    const timeouts = [];
    state._fetchText = async (url, timeoutMs) => { timeouts.push(timeoutMs); return JSON.stringify({ artist: 'A', title: 'B' }); };
    await state._updateMetadata();
    assert.deepEqual(timeouts, [META_JSON_TIMEOUT_MS]);
    assert.ok(META_JSON_TIMEOUT_MS >= 8000);
    fs.rmSync(dir, { recursive: true, force: true });

    // real fetch: answer after 3 s (radioradio.es: 3-7 s of TLS handshake) — empty with the old 2.5 s
    const { createServer } = await import('node:http');
    const srv = createServer((req, res) => setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end('{"title":"T"}'); }, 3000));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${srv.address().port}/now`;
      assert.equal(await AppState.prototype._fetchText.call({}, url, META_JSON_TIMEOUT_MS), '{"title":"T"}');
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  });

  it('JSON still returning the last song after its end → logo + default DLS, then the next track', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-trackend-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    state.muxRunning = true;
    state.preset.services.forEach((s, i) => { s.enabled = i === 0; });
    const svc = state.preset.services[0];
    Object.assign(svc.metadata, { mode: 'JSON', url: 'http://api.invalid/now', artistKey: 'artist', titleKey: 'title', slsKey: 'cover',
      startKey: '', durationKey: '', trackMaxMin: 8, defaultDls: 'Station name', defaultDlsAllowed: true, intervalSec: 10 });
    let api = { artist: 'A', title: 'Song 1', cover: 'http://img.invalid/1.jpg', start: Date.now() - 2 * 60000, type: 'song' };
    state._fetchText = async () => JSON.stringify(api);
    state._downloadImage = async () => false;   // no network in tests
    const rt = state.serviceRuntime.get(svc.id);
    const tick = async () => { rt.lastMetaUpdateMs = 0; await state._updateMetadata(); };

    await tick();
    assert.equal(rt.currentDls, 'A - Song 1', 'song playing for 2 min: title on air');
    assert.equal(rt.metaStatus.ok, true);
    assert.match(rt.metaStatus.msg, /artist ✓ · title ✓ · cover ✓/);
    api = { ...api, start: Date.now() - 9 * 60000 };          // same song reported 9 min after its start (ads)
    await tick();
    assert.equal(rt.currentDls, 'Station name', 'track over: default DLS');
    assert.equal(rt.currentSlsUrl, null, 'track over: no cover');
    await tick();   // a second tick in the 'over' state (log already written)
    assert.equal(rt.currentDls, 'Station name', 'still over on the next tick');
    assert.match(rt.metaStatus.msg, /item over \(song longer than 8 min\)/);
    assert.ok(rt.metaStatus.at > 0);
    api = { artist: 'B', title: 'Song 2', cover: 'http://img.invalid/2.jpg', start: Date.now() - 10000, type: 'song' };
    await tick();
    assert.equal(rt.currentDls, 'B - Song 2', 'next track back on air');
    api = { artist: 'Morning', title: 'Show', cover: 'http://img.invalid/show.jpg', start: Date.now() - 90 * 60000, type: 'show' };
    await tick();
    assert.equal(rt.currentDls, 'Morning - Show', 'a show running for 90 min keeps its title (and logo)');
    api = { artist: 'C', title: 'No type', cover: 'http://img.invalid/3.jpg', start: Date.now() - 30 * 60000 };
    await tick();
    assert.equal(rt.currentDls, 'C - No type', 'no type, no duration: never cut (previous behaviour)');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('track cover download failure', () => {
  it('the previous cover leaves the air, the download is retried, given up after 3 tries', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-coverfail-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    state.muxRunning = true;
    state.preset.services.forEach((s, i) => { s.enabled = i === 0; });
    const svc = state.preset.services[0];
    Object.assign(svc.metadata, { mode: 'JSON', url: 'http://api.invalid/now', artistKey: 'artist', titleKey: 'title', slsKey: 'cover',
      startKey: '', durationKey: '', trackMaxMin: 0, defaultDls: 'Station', defaultDlsAllowed: true, intervalSec: 10 });
    const slideDir = path.join(state._resolveMotDir(svc), 'slide');
    fs.mkdirSync(slideDir, { recursive: true });
    const cover = path.join(slideDir, 'cover.jpg');
    let api = { artist: 'A', title: 'Song 1', cover: 'http://img.invalid/1.jpg' };
    state._fetchText = async () => JSON.stringify(api);
    let works = true, calls = 0;
    state._downloadImage = async (url, dest) => { calls++; if (!works) return false; fs.writeFileSync(dest, 'x'); return true; };
    state._convertToSlide = (src, dest) => { fs.copyFileSync(src, dest); return true; };
    const rt = state.serviceRuntime.get(svc.id);
    const tick = async () => { rt.lastMetaUpdateMs = 0; await state._updateMetadata(); };

    await tick();
    assert.ok(fs.existsSync(cover), 'cover of song 1 on air');
    works = false;
    api = { artist: 'B', title: 'Song 2', cover: 'http://img.invalid/2.jpg' };
    await tick();
    assert.equal(rt.currentDls, 'B - Song 2');
    assert.ok(!fs.existsSync(cover), 'the cover of song 1 does not stay with song 2: logo back');
    works = true;
    await tick();
    assert.ok(fs.existsSync(cover), 'retried at the next tick: cover of song 2');
    assert.equal(rt.currentSlsUrl, 'http://img.invalid/2.jpg');
    works = false;
    api = { artist: 'C', title: 'Song 3', cover: 'http://img.invalid/3.jpg' };
    calls = 0;
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(calls, 3, 'given up after 3 tries for the same address');
    assert.ok(!fs.existsSync(cover));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('on-air slides: station logo every N seconds during a cover', () => {
  let dir, state, svc, slideDir, airDir, rt;
  // on-air names carry a version (cover__v<mtime><size>.jpg): compared by their slide/ name
  const air = () => fs.readdirSync(airDir).map((f) => f.replace(/__v[0-9a-z]+(?=\.[^.]+$)/, '')).sort();
  const put = (name, bytes) => fs.writeFileSync(path.join(slideDir, name), Buffer.alloc(bytes, 7));
  const elapse = (ms) => {   // move the rotation clock back instead of waiting
    if (rt.airLogoPhaseStartMs) rt.airLogoPhaseStartMs -= ms;
    if (rt.airLogoPhaseUntilMs) rt.airLogoPhaseUntilMs -= ms;
  };

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-logoevery-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    svc = state.preset.services[0];
    svc.metadata.logoEverySec = 60;
    svc.dab.padSize = 58;
    const mot = state._resolveMotDir(svc);
    slideDir = path.resolve(mot, svc.pad?.slideDir || 'slide');
    airDir = path.resolve(mot, 'air');
    fs.mkdirSync(slideDir, { recursive: true });
    rt = state.serviceRuntime.get(svc.id);
    put('logo.jpg', 7000);
    put('logo_1.jpg', 5000);
    put('cover.jpg', 20000);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('a new cover goes first', () => {
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg']);
  });

  it('after N seconds the logo replaces it just long enough to be sent, then the cover is back', () => {
    elapse(30000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg'], 'not yet (30 s < 60 s)');
    elapse(31000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg'], 'logo.jpg first');
    const window = rt.airLogoPhaseUntilMs - rt.airLogoPhaseStartMs;
    assert.ok(window >= 6000 && window <= 15000, `window ${window} ms for 7 kB at PAD 58`);
    elapse(window + 1);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg'], 'cover back');
  });

  it('logos take turns', () => {
    elapse(61000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo_1.jpg']);
  });

  it('a new cover (next track) cuts the logo phase and restarts the count', () => {
    const t = new Date(Date.now() + 5000);
    put('cover.jpg', 19000);
    fs.utimesSync(path.join(slideDir, 'cover.jpg'), t, t);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg']);
    elapse(30000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg'], 'count restarted with the new cover');
  });

  it('order: logo, cover, logo_1, cover, logo_2 … logo_10 (numeric), then back to logo', () => {
    for (const n of [2, 10]) put(`logo_${n}.jpg`, 4000);
    const seen = [];
    for (let i = 0; i < 4; i++) {
      elapse(61000);
      state._syncAirSlides(svc);
      seen.push(air()[0]);
      elapse(rt.airLogoPhaseUntilMs - rt.airLogoPhaseStartMs + 1);
      state._syncAirSlides(svc);
      assert.deepEqual(air(), ['cover.jpg'], 'the cover between two logos');
    }
    // the previous test left the rotation on logo_1.jpg
    assert.deepEqual(seen, ['logo_2.jpg', 'logo_10.jpg', 'logo.jpg', 'logo_1.jpg']);
  });

  it('logoEverySec = 0 → cover only', () => {
    svc.metadata.logoEverySec = 0;
    elapse(600000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg']);
  });
});

describe('on-air slides: default logo interval', () => {
  it('without setting, the logo comes back every 40 s during a cover', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-logodefault-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    const svc = state.preset.services[0];
    delete svc.metadata.logoEverySec;
    const mot = state._resolveMotDir(svc);
    const slideDir = path.resolve(mot, svc.pad?.slideDir || 'slide');
    fs.mkdirSync(slideDir, { recursive: true });
    fs.writeFileSync(path.join(slideDir, 'logo.jpg'), Buffer.alloc(5000, 1));
    fs.writeFileSync(path.join(slideDir, 'cover.jpg'), Buffer.alloc(15000, 2));
    const rt = state.serviceRuntime.get(svc.id);
    const air = () => fs.readdirSync(path.resolve(mot, 'air')).map((f) => f.replace(/__v[0-9a-z]+(?=\.[^.]+$)/, ''));
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg']);
    rt.airLogoPhaseStartMs -= 39000;
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg'], '39 s: still the cover');
    rt.airLogoPhaseStartMs -= 2000;
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg'], '41 s: the logo');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('on-air slides: time between logos (no cover)', () => {
  it('0 / absent: every logo on air (previous behaviour); N: one at a time, N s each (at least its send time); a cover still goes first', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-logorotate-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    const svc = state.preset.services[0];
    svc.dab.padSize = 58;
    const mot = state._resolveMotDir(svc);
    const slideDir = path.resolve(mot, svc.pad?.slideDir || 'slide');
    fs.mkdirSync(slideDir, { recursive: true });
    const put = (name, bytes) => fs.writeFileSync(path.join(slideDir, name), Buffer.alloc(bytes, 3));
    put('logo.jpg', 5000); put('logo_1.jpg', 30000); put('logo_2.jpg', 4000);
    const rt = state.serviceRuntime.get(svc.id);
    const air = () => fs.readdirSync(path.resolve(mot, 'air')).map((f) => f.replace(/__v[0-9a-z]+(?=\.[^.]+$)/, '')).sort();
    const elapse = (ms) => { rt.rotLogoUntilMs -= ms; };
    delete svc.metadata.logoRotateSec;
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg', 'logo_1.jpg', 'logo_2.jpg']);
    svc.metadata.logoRotateSec = 20;
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg']);
    elapse(19000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg'], '19 s: same logo');
    elapse(2000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo_1.jpg']);
    const stay = rt.rotLogoUntilMs - Date.now();
    assert.ok(stay > 20000, `30 kB at PAD 58 needs more than 20 s to be sent (${stay} ms)`);
    elapse(stay + 1);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo_2.jpg']);
    put('cover.jpg', 9000);
    svc.metadata.logoEverySec = 40;
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['cover.jpg'], 'a cover goes on air at once');
    fs.unlinkSync(path.join(slideDir, 'cover.jpg'));
    elapse(600000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg'], 'no cover any more: the turn goes on');
    fs.unlinkSync(path.join(slideDir, 'logo_1.jpg')); fs.unlinkSync(path.join(slideDir, 'logo_2.jpg'));
    elapse(600000);
    state._syncAirSlides(svc);
    assert.deepEqual(air(), ['logo.jpg'], 'one logo left: on air, nothing to turn');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('JSON: repaired DLS text (cleanDlsText) and cover downloads', () => {
  it('a title repaired on air is not taken for a new track at every tick', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-dlsclean-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const lines = [];
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line: (scope, msg) => lines.push(msg) }, processManager: { isRunning: () => false } });
    state._initRuntime();
    state.muxRunning = true;
    state.preset.services.forEach((s, i) => { s.enabled = i === 0; });
    const svc = state.preset.services[0];
    Object.assign(svc.metadata, { mode: 'JSON', url: 'http://api.invalid/now', artistKey: 'artist', titleKey: 'title', slsKey: 'cover',
      startKey: '', durationKey: '', trackMaxMin: 0, defaultDls: 'Station', defaultDlsAllowed: true, intervalSec: 10 });
    state._fetchText = async () => JSON.stringify({ artist: 'INDILA', title: 'DerniÃ¨re danse', cover: 'http://img.invalid/1.jpg' });
    state._downloadImage = async () => false;   // no network in tests
    const rt = state.serviceRuntime.get(svc.id);
    for (let i = 0; i < 3; i++) { rt.lastMetaUpdateMs = 0; await state._updateMetadata(); }
    assert.equal(rt.currentDls, 'INDILA - Dernière danse', 'repaired on air');
    assert.equal(lines.filter((l) => /\(new track\)/.test(l)).length, 1, 'one new track, not one per tick');
  });
});

describe('picture download failure: one line of the station, without the address', () => {
  it('names the station, the kind of picture, the reason and the site', async () => {
    const http = await import('node:http');
    const srv = http.createServer((req, res) => { res.writeHead(400); res.end(); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const host = `127.0.0.1:${srv.address().port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-imgfail-'));
    try {
      fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
      fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
      const lines = [];
      const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line: (scope, msg, level) => lines.push([scope, msg, level]) }, processManager: { isRunning: () => false } });
      lines.length = 0;
      const dest = path.join(dir, 'a.jpg');
      assert.equal(await state._downloadImage(`http://${host}/iu/?u=long`, dest, { id: 'F001' }, 'logo'), false);
      assert.deepEqual(lines.filter((l) => l[2] !== 'DEBUG'), [['svc:F001:meta', `[err] logo download failed: HTTP 400 (${host})`, 'WARN']]);
      lines.length = 0;
      srv.close(); srv.closeAllConnections();
      assert.equal(await state._downloadImage(`http://${host}/b.jpg`, dest, { id: 'F001' }, 'cover (JSON)'), false);
      const [line, ...more] = lines.filter((l) => l[2] !== 'DEBUG');
      assert.equal(more.length, 0);
      assert.equal(line[2], 'ERROR');
      assert.match(line[1], /^\[err\] cover \(JSON\) download failed: \w+ \(127\.0\.0\.1:\d+\)$/);
    } finally {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('cover download: a "?" belonging to the file name', () => {
  it('retries once with the "?" encoded after a 404; a working query string is left alone', async () => {
    const http = await import('node:http');
    const seen = [];
    const srv = http.createServer((req, res) => {
      seen.push(req.url);
      if (req.url === '/covers/o_que_sera%3F__tu_verras_.jpg' || req.url === '/img.jpg?size=big') { res.writeHead(200); return res.end('JPEG'); }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-cover-q-'));
    try {
      fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
      fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
      const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
      assert.equal(await state._downloadImage(`${base}/covers/o_que_sera?__tu_verras_.jpg`, path.join(dir, 'a.jpg'), { id: 'F001' }, 'cover (JSON)'), true);
      assert.equal(fs.readFileSync(path.join(dir, 'a.jpg'), 'utf8'), 'JPEG');
      assert.deepEqual(seen, ['/covers/o_que_sera?__tu_verras_.jpg', '/covers/o_que_sera%3F__tu_verras_.jpg']);
      seen.length = 0;
      assert.equal(await state._downloadImage(`${base}/img.jpg?size=big`, path.join(dir, 'b.jpg'), { id: 'F001' }, 'cover (JSON)'), true);
      assert.deepEqual(seen, ['/img.jpg?size=big']);
      seen.length = 0;
      assert.equal(await state._downloadImage(`${base}/missing.jpg?x=1`, path.join(dir, 'c.jpg'), { id: 'F001' }, 'cover (JSON)'), false);
      assert.equal(seen.length, 2);   // one retry only
    } finally {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('encoder stop reason (encoderErrorLine)', () => {
  it('keeps the last error line of odr-audioenc stderr, ignores the VU meter and plain lines', () => {
    const t = 'Initialising ALSA...\nALSA lib confmisc.c:165:(snd_config_get_card) Cannot get card index for Nope\nInitialising input triggered exception: cannot open audio device plughw:CARD=Nope,DEV=0(No such device)\n';
    assert.equal(encoderErrorLine(t), 'Initialising input triggered exception: cannot open audio device plughw:CARD=Nope,DEV=0(No such device)');
    assert.equal(encoderErrorLine('In: [!=====|=====!] P U'), null);
    assert.equal(encoderErrorLine('Starting encoding\nPAD socket opened'), null);
    assert.equal(encoderErrorLine(''), null);
  });
});

describe('sound card source: one ALSA device for one service (server side)', () => {
  it('refuses a second service on the same card (import / edit), accepts another card', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-alsa-dup-'));
    try {
      fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
      fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
      const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
      const base = structuredClone(state.preset.services[0]);
      const mk = (id, uri) => ({ ...structuredClone(base), id, identity: { ...base.identity, pi: `0x${id}`, serviceIdHex: `0x${id}`, ps8: id, ps16: id }, input: { ...base.input, mode: 'ALSA', uri, backupUri: '' }, network: { ediOutputTcp: { host: '127.0.0.1', port: 9800 + Number.parseInt(id.slice(-1), 16) } } });
      state.upsertService(mk('E001', 'plughw:CARD=Device,DEV=0'));
      assert.throws(() => state.upsertService(mk('E002', 'plughw:card=device,dev=0')), /already used by E001/);
      state.upsertService(mk('E003', 'plughw:CARD=Other,DEV=0'));
      assert.throws(() => state.setService('E003', { input: { uri: 'plughw:CARD=Device,DEV=0' } }), /already used by E001/);
      state.setService('E001', { input: { uri: 'plughw:CARD=Device,DEV=0' } });   // its own card: fine
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dabmuxErrorLine — why odr-dabmux stops, shown in the ERROR line', () => {
  it('reads its ERROR / ALERT lines and the what() of an exception', () => {
    assert.equal(dabmuxErrorLine("2026-12-02Z21:01:48 ERROR Service short label CR Xmas is not subset of label 'CroonerRadioXmas'"),
      "Service short label CR Xmas is not subset of label 'CroonerRadioXmas'");
    assert.equal(dabmuxErrorLine('  what():  Address already in use'), 'Address already in use');
  });
  it('ignores normal lines and warnings', () => {
    assert.equal(dabmuxErrorLine('2026-12-02Z21:01:48       ODR-DabMux 5.1.0 starting up'), null);
    assert.equal(dabmuxErrorLine('2026-12-02Z21:01:48 WARN  Service short label undefined, truncating label S'), null);
    assert.equal(dabmuxErrorLine(''), null);
  });
});

describe('onAirItemKeys — list announcing the next item ahead', async () => {
  const { onAirItemKeys } = await import('../src/appState.js');
  const now = Date.UTC(2026, 11, 11, 16, 39, 0);
  // Fun Radio /ws/live/<id>/last-tracks: [next, current, previous], times in ms
  const list = [
    { artist: 'Sabrina', title: 'Boy boys boys', image: null, startDate: now + 254000, endDate: now + 415000 },
    { artist: 'Mark Ronson', title: 'Uptown Funk', image: 'u.jpg', startDate: now - 21000, endDate: now + 245000 },
    { artist: 'Da Hool', title: 'Meet Her', image: null, startDate: now - 305000, endDate: now - 62000 },
  ];
  const keys = { artistKey: '0.artist', titleKey: '0.title', slsKey: '0.image', dlsKey: '', typeKey: undefined, durationKey: undefined, startKey: '0.startDate' };
  it('item of the key not started yet: keys moved to the item on air', () => {
    const k = onAirItemKeys(list, keys, now);
    assert.equal(k.artistKey, '1.artist');
    assert.equal(k.titleKey, '1.title');
    assert.equal(k.slsKey, '1.image');
    assert.equal(k.startKey, '1.startDate');
    assert.equal(k.dlsKey, '');
  });
  it('item of the key already on air: keys unchanged', () => {
    assert.deepEqual(onAirItemKeys(list.slice(1), keys, now), keys);
  });
  it('gap between two songs: the last one started stays', () => {
    const k = onAirItemKeys(list, keys, now + 250000);   // Uptown Funk ended, Sabrina not started
    assert.equal(k.titleKey, '1.title');
  });
  it('nested list, alternatives and seconds / ISO times', () => {
    const data = { data: { tracks: [{ title: 'N', start: String((now + 60000) / 1000) }, { title: 'C', start: new Date(now - 1000).toISOString() }] } };
    const k = onAirItemKeys(data, { artistKey: 'data.tracks.0.artist|artist', titleKey: 'data.tracks.0.title' }, now);
    assert.equal(k.titleKey, 'data.tracks.1.title');
    assert.equal(k.artistKey, 'data.tracks.1.artist|artist');
  });
  it('no list index, no start time, nothing started: keys unchanged', () => {
    const plain = { artistKey: 'now.artist', titleKey: 'now.title' };
    assert.deepEqual(onAirItemKeys({ now: { title: 'x' } }, plain, now), plain);
    assert.deepEqual(onAirItemKeys([{ title: 'a' }, { title: 'b' }], keys, now), keys);
    assert.deepEqual(onAirItemKeys([{ title: 'a', startDate: now + 1000 }], keys, now), keys);
  });
});
