// Metadata pushed by the playout software (service metadata mode 'PUSH'): helpers of the
// /api/push/:id routes. The keys live in data/.metadata-push.json (0600, never served nor exported).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { readJson, writeJson } from './fsutil.js';

// File: { key, createdAt, services: { <service id>: { key, createdAt } } }. `key` = key for all services
// (the original single key, kept for existing installations); each service may also have its own key,
// which only pushes to that service: renewing it leaves the other stations untouched.
const validKey = (k) => (typeof k === 'string' && k.length >= 16 ? k : '');

export function readPushKey(file) {
  return validKey(readJson(file, null)?.key);
}

// Key of one service ('' = none)
export function readServicePushKey(file, id) {
  return validKey(readJson(file, null)?.services?.[id]?.key);
}

function writePushFile(file, data) {
  writeJson(file, data);
  fs.chmodSync(file, 0o600);
}

// New key for all services (the per-service keys are kept)
export function createPushKey(file) {
  const key = crypto.randomBytes(24).toString('base64url');
  const data = readJson(file, null) || {};
  writePushFile(file, { ...data, key, createdAt: new Date().toISOString() });
  return key;
}

// New key for one service: replaces only that service's previous key
export function createServicePushKey(file, id) {
  const key = crypto.randomBytes(24).toString('base64url');
  const data = readJson(file, null) || {};
  writePushFile(file, { ...data, services: { ...(data.services || {}), [id]: { key, createdAt: new Date().toISOString() } } });
  return key;
}

// Service key removed (service deleted, or key revoked). true if there was one.
export function deleteServicePushKey(file, id) {
  const data = readJson(file, null);
  if (!data?.services?.[id]) return false;
  const services = { ...data.services };
  delete services[id];
  writePushFile(file, { ...data, services });
  return true;
}

// The service id changed (PI renamed): its key follows it
export function renameServicePushKey(file, from, to) {
  const data = readJson(file, null);
  if (!data?.services?.[from] || from === to) return false;
  const services = { ...data.services, [to]: data.services[from] };
  delete services[from];
  writePushFile(file, { ...data, services });
  return true;
}

// May this key push to service `id`? The key for all services, or that service's own key.
export function pushKeyAllows(file, given, id) {
  const data = readJson(file, null);
  if (pushKeyMatches(given, validKey(data?.key))) return true;
  return Boolean(id) && pushKeyMatches(given, validKey(data?.services?.[id]?.key));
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
