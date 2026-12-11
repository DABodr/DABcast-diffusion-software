// Metadata pushed by the playout (metadata mode 'PUSH', /api/push/:id): helpers and metadata loop.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppState } from '../src/appState.js';
import { DEFAULT_SETTINGS } from '../src/defaults.js';
import { readPushKey, createPushKey, readServicePushKey, createServicePushKey, deleteServicePushKey, renameServicePushKey, pushKeyAllows, pushKeyMatches, findPushService, normalizePushFields, imageKind, multipartFile } from '../src/metadataPush.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoPreset = path.resolve(__dirname, 'fixtures/preset-7-services.json');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);

describe('metadata push helpers', () => {
  it('key: created 0600, read back, compared', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-pushkey-'));
    const file = path.join(dir, '.metadata-push.json');
    assert.equal(readPushKey(file), '');
    const key = createPushKey(file);
    assert.ok(key.length >= 30);
    assert.equal(readPushKey(file), key);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(pushKeyMatches(key, key));
    assert.ok(!pushKeyMatches(`${key}x`, key));
    assert.ok(!pushKeyMatches('', key));
    assert.ok(!pushKeyMatches(key, ''));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('per-service keys: each pushes to its own service only; the key for all services keeps working', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-pushkey-'));
    const file = path.join(dir, '.metadata-push.json');
    assert.ok(!pushKeyAllows(file, 'anything', 'E0A1'), 'no file: nothing accepted');
    const all = createPushKey(file);
    const a = createServicePushKey(file, 'E0A1');
    const b = createServicePushKey(file, 'F201');
    assert.equal(readPushKey(file), all, 'service keys leave the key for all services');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(pushKeyAllows(file, all, 'E0A1') && pushKeyAllows(file, all, 'F201'));
    assert.ok(pushKeyAllows(file, a, 'E0A1'));
    assert.ok(!pushKeyAllows(file, a, 'F201'), 'a service key never pushes to another service');
    assert.ok(!pushKeyAllows(file, a, undefined));
    // renewing one service key leaves the others (and the key for all services) untouched
    const a2 = createServicePushKey(file, 'E0A1');
    assert.ok(!pushKeyAllows(file, a, 'E0A1') && pushKeyAllows(file, a2, 'E0A1'));
    assert.ok(pushKeyAllows(file, b, 'F201') && pushKeyAllows(file, all, 'E0A1'));
    // renewing the key for all services keeps the service keys
    createPushKey(file);
    assert.equal(readServicePushKey(file, 'F201'), b);
    // PI renamed: the key follows; deleted: gone
    assert.ok(renameServicePushKey(file, 'F201', 'F202'));
    assert.ok(pushKeyAllows(file, b, 'F202') && !pushKeyAllows(file, b, 'F201'));
    assert.ok(deleteServicePushKey(file, 'F202'));
    assert.ok(!pushKeyAllows(file, b, 'F202'));
    assert.ok(!deleteServicePushKey(file, 'F202'));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('old file (one key, no services) still read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-pushkey-'));
    const file = path.join(dir, '.metadata-push.json');
    fs.writeFileSync(file, JSON.stringify({ key: 'k'.repeat(32), createdAt: '2026-01-01T00:00:00Z' }));
    assert.ok(pushKeyAllows(file, 'k'.repeat(32), 'E0A1'));
    assert.equal(readServicePushKey(file, 'E0A1'), '');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('service by id or PI, case and 0x ignored', () => {
    const list = [{ id: 'E0A1', identity: { pi: '0xE0A1' } }, { id: 'abc', identity: { pi: '0xF201' } }];
    assert.equal(findPushService(list, 'e0a1').id, 'E0A1');
    assert.equal(findPushService(list, '0xF201').id, 'abc');
    assert.equal(findPushService(list, 'ABC').id, 'abc');
    assert.equal(findPushService(list, 'FFFF'), null);
  });

  it('fields: trimmed, capped, cover only http(s), duration in seconds', () => {
    const f = normalizePushFields({ artist: ' Apollo Four Forty\n', title: 'Yo! Future', image: 'C:\\Images\\a.jpg', type: 'Music', duration: '246', key: 'secret' });
    assert.deepEqual(f, { artist: 'Apollo Four Forty', title: 'Yo! Future', dls: '', cover: '', type: 'Music', duration: 246 });
    assert.equal(normalizePushFields({ cover: 'http://pc/c.jpg' }).cover, 'http://pc/c.jpg');
    assert.equal(normalizePushFields({ title: 'x'.repeat(999) }).title.length, 256);
    assert.equal(normalizePushFields({ duration: '-3' }).duration, '');
  });

  it('cover file: JPEG / PNG / WebP recognised from the bytes', () => {
    assert.equal(imageKind(JPEG), 'jpeg');
    assert.equal(imageKind(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)])), 'png');
    assert.equal(imageKind(Buffer.from('RIFF0000WEBPVP8 ', 'latin1')), 'webp');
    assert.equal(imageKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), '');
  });
});

describe('metadata push: multipart cover upload', () => {
  it('file part found whatever its field name (C# MultipartFormDataContent style), text parts skipped', () => {
    const b = 'b2c1e7f0-9d3a';
    const body = Buffer.concat([
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name=artist\r\n\r\nA\r\n`),
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name=slide_file; filename=Four80East.jpg; filename*=utf-8''Four80East.jpg\r\n\r\n`),
      JPEG, Buffer.from(`\r\n--${b}--\r\n`),
    ]);
    assert.ok(multipartFile(body, `multipart/form-data; boundary="${b}"`).equals(JPEG));
    assert.ok(multipartFile(body, `multipart/form-data; boundary=${b}`).equals(JPEG));
    assert.equal(multipartFile(body, 'multipart/form-data'), null);
    assert.equal(multipartFile(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name=x\r\n\r\nv\r\n--${b}--`), `multipart/form-data; boundary=${b}`), null);
  });
});

describe('metadata mode PUSH', () => {
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-push-'));
    fs.mkdirSync(path.join(dir, 'presets'), { recursive: true });
    fs.copyFileSync(demoPreset, path.join(dir, 'presets', 'demo.json'));
    const state = new AppState({ settings: structuredClone(DEFAULT_SETTINGS), dataDir: dir, logger: { line() {} }, processManager: { isRunning: () => false } });
    state._initRuntime();
    state.muxRunning = true;
    state.preset.services.forEach((s, i) => { s.enabled = i === 0; });
    const svc = state.preset.services[0];
    Object.assign(svc.metadata, { mode: 'PUSH', url: 'http://stale.invalid/json', artistKey: 'stale', titleKey: 'stale', slsKey: 'stale',
      defaultDls: 'Station', defaultDlsAllowed: true, trackMaxMin: 8 });
    state._fetchText = async () => { throw new Error('PUSH never reads a URL'); };
    state._downloadImage = async () => false;
    state._convertToSlide = (src, dest) => { fs.copyFileSync(src, dest); return true; };
    const slideDir = path.join(state._resolveMotDir(svc), 'slide');
    fs.mkdirSync(slideDir, { recursive: true });
    const rt = state.serviceRuntime.get(svc.id);
    const tick = async () => { rt.lastMetaUpdateMs = 0; await state._updateMetadata(); };
    return { dir, state, svc, rt, tick, cover: path.join(slideDir, 'cover.jpg') };
  };

  it('refused for a service not in PUSH mode, cover refused before an item', () => {
    const { dir, state, svc } = setup();
    assert.throws(() => state.pushCover(svc.id, JPEG), /before its cover/);
    svc.metadata.mode = 'JSON';
    assert.throws(() => state.pushMetadata(svc.id, normalizePushFields({ title: 'x' })), (e) => e.status === 409);
    assert.throws(() => state.pushMetadata('NOPE', {}), (e) => e.status === 404);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('default text until a push, then "Artist - Title"; the JSON keys of the service are ignored', async () => {
    const { dir, state, svc, rt, tick } = setup();
    await tick();
    assert.equal(rt.currentDls, 'Station');
    assert.match(rt.metaStatus.msg, /waiting for the playout/);
    state.pushMetadata(svc.id, normalizePushFields({ artist: 'Apollo Four Forty', title: 'Yo! Future', type: 'Music', duration: 246 }));
    assert.equal(rt.lastMetaUpdateMs, 0, 'applied at the next tick');
    await tick();
    assert.equal(rt.currentDls, 'Apollo Four Forty - Yo! Future');
    assert.match(rt.metaStatus.msg, /^Pushed: artist ✓ · title ✓/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('cover file pushed after the item goes on air; a new item drops it', async () => {
    const { dir, state, svc, tick, cover } = setup();
    state.pushMetadata(svc.id, normalizePushFields({ artist: 'A', title: 'Song 1' }));
    state.pushCover(svc.id, JPEG);
    await tick();
    assert.ok(fs.existsSync(cover), 'pushed cover on air');
    state.pushMetadata(svc.id, normalizePushFields({ artist: 'B', title: 'Song 2' }));
    await tick();
    assert.ok(!fs.existsSync(cover), 'item without cover: logo back');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('item without cover: no logo while its cover file may still come, then the logo', async () => {
    const { dir, state, svc, rt, tick } = setup();
    fs.writeFileSync(path.join(state._resolveMotDir(svc), 'slide', 'logo.jpg'), JPEG);
    svc.metadata.logoEverySec = 0;
    state.pushMetadata(svc.id, normalizePushFields({ artist: 'A', title: 'Song 1' }));
    await tick();
    assert.deepEqual(rt.airSlides, [], 'logo not sent between the item and its cover');
    state.pushCover(svc.id, JPEG);
    await tick();
    assert.deepEqual(rt.airSlides, ['cover.jpg']);
    state.pushMetadata(svc.id, normalizePushFields({ artist: 'B', title: 'Song 2' }));
    state._pushedMeta.get(svc.id).start = new Date(Date.now() - 5000).toISOString();   // no cover came
    await tick();
    assert.deepEqual(rt.airSlides, ['logo.jpg']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('item over after its duration (+ grace): default text and no cover', async () => {
    const { dir, state, svc, rt, tick } = setup();
    state.pushMetadata(svc.id, normalizePushFields({ artist: 'A', title: 'Short', duration: 10 }));
    state._pushedMeta.get(svc.id).start = new Date(Date.now() - 60000).toISOString();   // pushed one minute ago
    await tick();
    assert.equal(rt.currentDls, 'Station');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('dls text sent as it is, artist / title only for the DL+ tags', async () => {
    const { dir, state, svc, rt, tick } = setup();
    state.pushMetadata(svc.id, normalizePushFields({ artist: 'Indila', title: 'Tourner dans le vide', dls: 'Now: Indila with Tourner dans le vide' }));
    await tick();
    assert.equal(rt.currentDls, 'Now: Indila with Tourner dans le vide');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
