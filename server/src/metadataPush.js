// Metadata pushed by the playout software (service metadata mode 'PUSH'): helpers of the
// /api/push/:id routes. The key lives in data/.metadata-push.json (0600, never served nor exported).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { readJson, writeJson } from './fsutil.js';

export function readPushKey(file) {
  const key = readJson(file, null)?.key;
  return typeof key === 'string' && key.length >= 16 ? key : '';
}

export function createPushKey(file) {
  const key = crypto.randomBytes(24).toString('base64url');
  writeJson(file, { key, createdAt: new Date().toISOString() });
  fs.chmodSync(file, 0o600);
  return key;
}

// Constant-time comparison (hashes of equal length)
export function pushKeyMatches(given, stored) {
  if (!stored || typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(stored).digest();
  return crypto.timingSafeEqual(a, b);
}

// Service named in the URL: its id or its PI (E0A1, 0xE0A1, case ignored)
export function findPushService(services, ref) {
  const r = String(ref || '').trim().toUpperCase().replace(/^0X/, '');
  if (!r) return null;
  return (services || []).find((s) => String(s.id || '').toUpperCase() === r
    || String(s.identity?.pi || '').toUpperCase().replace(/^0X/, '') === r) || null;
}

const text = (v, max) => (v == null ? '' : String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max));

// Fields of a push (query string, form or JSON body). A push describes the whole item now on air:
// a field left out is empty (no cover → logo, unless a cover file is sent afterwards).
export function normalizePushFields(src = {}) {
  const cover = text(src.cover ?? src.image, 2048);
  const dur = Number(src.duration);
  return {
    artist: text(src.artist, 256),
    title: text(src.title, 256),
    dls: text(src.dls ?? src.text, 512),
    cover: /^https?:\/\//i.test(cover) ? cover : '',
    type: text(src.type, 64),
    duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : '',
  };
}

// Cover file sent as the request body: JPEG / PNG / WebP only (checked on the bytes, not the header)
export function imageKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return '';
}

// Cover sent as multipart/form-data (e.g. C# MultipartFormDataContent, field 'slide_file' as for the
// EncoderManager /api/setSLS call): bytes of the first part that carries a file name, null otherwise.
export function multipartFile(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ''));
  if (!Buffer.isBuffer(buf) || !m) return null;
  const delim = Buffer.from(`--${m[1] || m[2]}`);
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    const headStart = pos + delim.length + 2;   // after the boundary and its CRLF
    const headEnd = buf.indexOf('\r\n\r\n', headStart);
    if (headEnd === -1) return null;
    const next = buf.indexOf(Buffer.concat([Buffer.from('\r\n'), delim]), headEnd + 4);
    if (next === -1) return null;
    if (/filename\*?=/i.test(buf.subarray(headStart, headEnd).toString('latin1'))) return buf.subarray(headEnd + 4, next);
    pos = next + 2;
  }
  return null;
}
