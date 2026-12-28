// Web page files (.html / .js / .css of web/) sent gzipped, without a dependency: about four times less to
// download on a phone away from home. Each file is compressed once, asynchronously, and kept in memory until it
// changes. Anything else (no gzip accepted, Range, unknown file, error) goes to the next handler, as before.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzip = promisify(zlib.gzip);
const stat = promisify(fs.stat);
const readFile = promisify(fs.readFile);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

export function gzipStatic(dir) {
  const cache = new Map();   // file -> { stamp, ready: Promise<{ body, etag }> }
  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const name = req.path === '/' ? 'index.html' : (/^\/([\w-]+\.(?:html|js|css))$/.exec(req.path) || [])[1];
    if (!name) return next();
    res.vary('Accept-Encoding');
    if (req.headers.range || !/\bgzip\b/.test(req.headers['accept-encoding'] || '') || req.acceptsEncodings('gzip') !== 'gzip') return next();
    let hit;
    try {
      const file = path.join(dir, name);
      const st = await stat(file);
      const stamp = `${st.mtimeMs}-${st.size}`;
      let entry = cache.get(name);
      if (!entry || entry.stamp !== stamp) {
        entry = { stamp, ready: readFile(file).then(async (raw) => ({
          body: await gzip(raw, { level: 9 }),
          etag: `W/"gz-${crypto.createHash('sha1').update(raw).digest('base64url')}"`,
        })) };
        cache.set(name, entry);
      }
      hit = await entry.ready;
    } catch {
      cache.delete(name);
      return next();
    }
    // no-cache: checked at each load (304 when unchanged), so an update is used at once
    res.set({ 'Cache-Control': 'no-cache', 'Content-Type': TYPES[path.extname(name)], 'Content-Encoding': 'gzip', ETag: hit.etag });
    res.send(hit.body);   // answers 304 by itself when the browser already has this version
  };
}
