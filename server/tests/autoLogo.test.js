import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoLogoInfo, markAutoLogo } from '../src/autoLogo.js';

describe('generated station logo', () => {
  it('is known as generated until another picture takes its place', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autologo-'));
    const mot = path.join(root, 'F1A1'), slide = path.join(mot, 'slide');
    assert.deepEqual(autoLogoInfo(mot), { logo: false, auto: false });
    fs.mkdirSync(slide, { recursive: true });
    fs.writeFileSync(path.join(slide, 'cover.jpg'), 'song');
    assert.equal(autoLogoInfo(mot).logo, false, 'a cover is not a logo');
    fs.writeFileSync(path.join(slide, 'logo.jpg'), 'generated');
    assert.deepEqual(autoLogoInfo(mot), { logo: true, auto: false });
    markAutoLogo(mot, { ps8: 'Radio 1', color: 4 });
    assert.deepEqual(autoLogoInfo(mot), { logo: true, auto: true, ps8: 'Radio 1', color: 4 });
    fs.renameSync(mot, path.join(root, 'F1A9'));   // PI changed
    assert.equal(autoLogoInfo(path.join(root, 'F1A9')).auto, true);
    fs.writeFileSync(path.join(root, 'F1A9/slide/logo.jpg'), 'the real logo of the station');
    assert.deepEqual(autoLogoInfo(path.join(root, 'F1A9')), { logo: true, auto: false });
    fs.rmSync(root, { recursive: true, force: true });
  });
});
