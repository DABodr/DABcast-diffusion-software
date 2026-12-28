import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { gzipStatic } from '../src/gzipStatic.js';

describe('page files sent gzipped', () => {
  let dir, srv, port;
  const get = (url, headers = {}, method = 'GET') => new Promise((ok, ko) => {
    http.request({ port, path: url, method, headers }, (res) => {
      const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => ok({ status: res.statusCode, h: res.headers, body: Buffer.concat(b) }));
    }).on('error', ko).end();
  });
  const gz = { 'Accept-Encoding': 'gzip, br' };
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<p>é</p>'.repeat(500));
    fs.writeFileSync(path.join(dir, 'app.js'), 'let a = 1;\n'.repeat(500));
    fs.writeFileSync(path.join(dir, 'logo.png'), 'png');
    const app = express();
    app.use(gzipStatic(dir));
    app.use(express.static(dir));
    await new Promise((r) => { srv = app.listen(0, r); });
    port = srv.address().port;
  });
  after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('same content, smaller, right type, checked at each load', async () => {
    for (const [url, file, type] of [['/', 'index.html', /text\/html/], ['/app.js?v=1', 'app.js', /javascript/]]) {
      const r = await get(url, gz);
      assert.equal(r.h['content-encoding'], 'gzip');
      assert.match(r.h['content-type'], type);
      assert.equal(r.h['cache-control'], 'no-cache');
      assert.match(r.h.vary, /Accept-Encoding/);
      const raw = fs.readFileSync(path.join(dir, file));
      assert.ok(r.body.length < raw.length / 4);
      assert.deepEqual(zlib.gunzipSync(r.body), raw);
      assert.equal((await get(url, { ...gz, 'If-None-Match': r.h.etag })).status, 304);
    }
  });
  it('a changed file is sent again', async () => {
    const old = (await get('/app.js', gz)).h.etag;
    fs.writeFileSync(path.join(dir, 'app.js'), 'let b = 22;\n'.repeat(400));
    const r = await get('/app.js', { ...gz, 'If-None-Match': old });
    assert.equal(r.status, 200);
    assert.match(zlib.gunzipSync(r.body).toString(), /^let b/);
  });
  it('left to the usual handler: no gzip, Range, pictures, unknown or outside files', async () => {
    for (const h of [{}, { 'Accept-Encoding': 'gzip;q=0' }, { ...gz, Range: 'bytes=0-9' }]) {
      assert.equal((await get('/app.js', h)).h['content-encoding'], undefined);
    }
    assert.equal((await get('/logo.png', gz)).body.toString(), 'png');
    assert.equal((await get('/none.js', gz)).status, 404);
    assert.equal((await get('/..%2fapp.js', gz)).h['content-encoding'], undefined);
    assert.equal((await get('/app.js', gz, 'HEAD')).body.length, 0);
  });
});
