import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logoSourceFile, logoSources, updateLogoSources } from '../src/logoSource.js';

describe('picture a logo was made from', () => {
  it('is kept while the logo is the one made from it', () => {
    const mot = fs.mkdtempSync(path.join(os.tmpdir(), 'logosrc-'));
    const slide = (n, t) => fs.writeFileSync(path.join(mot, 'slide', n), t);
    fs.mkdirSync(path.join(mot, 'slide'));
    assert.deepEqual(logoSources(mot), []);
    updateLogoSources(mot);
    assert.equal(fs.existsSync(path.join(mot, 'source')), false, 'nothing created without a picture');
    slide('logo.jpg', 'framed'); updateLogoSources(mot, { name: 'logo.jpg', buf: Buffer.from('original') });
    slide('logo_1.jpg', 'framed 1'); updateLogoSources(mot, { name: 'logo_1.jpg', buf: Buffer.from('original 1') });
    assert.deepEqual(logoSources(mot).sort(), ['logo.jpg', 'logo_1.jpg']);
    assert.equal(fs.readFileSync(logoSourceFile(mot, 'logo_1.jpg'), 'utf8'), 'original 1');
    slide('logo.jpg', 'downloaded from an address');   // another writer
    assert.equal(logoSourceFile(mot, 'logo.jpg'), null);
    fs.unlinkSync(path.join(mot, 'slide/logo_1.jpg'));
    updateLogoSources(mot);
    assert.deepEqual(fs.readdirSync(path.join(mot, 'source')), ['index.json']);
    for (const bad of ['../slide/logo.jpg', 'index.json', 'cover.jpg']) assert.equal(logoSourceFile(mot, bad), null);
    fs.rmSync(mot, { recursive: true, force: true });
  });
});
