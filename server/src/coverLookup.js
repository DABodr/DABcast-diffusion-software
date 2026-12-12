// Cover of the current song found on the web, for the 'Stream (ICY)' metadata mode (option
// metadata.coverLookup = 'web', off by default): iTunes Search API first, Deezer as a fallback.
// Both are public, free and keyless. A cover is kept only when the artist AND the title of the
// result match the ICY title: no cover (logo on air) is better than a wrong one.
// Pure module (fetch injectable), results cached in memory: one search per song.

import { splitLooseDash, stripTitleJunk } from './utils/dlplus.js';

const CACHE_MAX = 300;
const HIT_TTL_MS = 24 * 3600 * 1000;
const MISS_TTL_MS = 6 * 3600 * 1000;
const cache = new Map();   // key → { at, result }

// lower case, no accents, no (…) / […] parts, no "feat. …", punctuation → spaces
export function normalizeName(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\s(feat|ft|featuring)\.?\s.*$/, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^the\s+/, '')
    .trim();
}

// main artist only: "A & B", "A, B", "A x B", "A feat. B", "A vs B" → "a"
function mainArtist(s) {
  return normalizeName(String(s || '').split(/\s*(?:,|&|\+|\bx\b|\/|\bvs\.?\b|\bwith\b|\bfeat\.?|\bft\.?|\bfeaturing\b)\s*/i)[0]);
}

// "Artist - Title" (also – and —): first separator, both sides needed
export function splitArtistTitle(text) {
  const m = String(text || '').match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (!m) return splitLooseDash(text);   // "B movie- Nowhere girl": same rule as the DL+ split
  const artist = m[1].trim(), title = m[2].trim();
  return artist && title ? { artist, title } : null;
}

export function namesMatch(candArtist, candTitle, artist, title) {
  const ca = normalizeName(candArtist), a = normalizeName(artist);
  const cma = mainArtist(candArtist), ma = mainArtist(artist);
  // spaces ignored too: "Fontaines DC" = "Fontaines D.C."
  const artistOk = Boolean(a && ca) && (ca === a || ca.replace(/ /g, '') === a.replace(/ /g, '') || cma === ma || ca.includes(a) || a.includes(ca) || (ma.length >= 3 && ca.includes(ma)));
  const ct = normalizeName(candTitle), t = normalizeName(title);
  // spaces ignored too: "Ton e-toile" (accent lost upstream) = "Ton étoile"
  const titleOk = Boolean(t && ct) && (ct === t || ct.replace(/ /g, '') === t.replace(/ /g, '')
    || (t.length >= 4 && (ct.startsWith(t) || t.startsWith(ct))));
  return artistOk && titleOk;
}

async function getJson(fetchImpl, url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function searchItunes(fetchImpl, artist, title, timeoutMs) {
  const url = `https://itunes.apple.com/search?media=music&entity=song&limit=10&term=${encodeURIComponent(`${artist} ${title}`)}`;
  const j = await getJson(fetchImpl, url, timeoutMs);
  const hit = (j?.results || []).find((r) => r.artworkUrl100 && namesMatch(r.artistName, r.trackName, artist, title));
  return hit ? hit.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.') : '';
}

async function searchDeezer(fetchImpl, artist, title, timeoutMs) {
  const q = `artist:"${artist.replace(/"/g, '')}" track:"${title.replace(/"/g, '')}"`;
  const j = await getJson(fetchImpl, `https://api.deezer.com/search?limit=10&q=${encodeURIComponent(q)}`, timeoutMs);
  if (j?.error) throw new Error(String(j.error.message || 'Deezer error'));
  const hit = (j?.data || []).find((r) => (r.album?.cover_big || r.album?.cover_xl) && namesMatch(r.artist?.name, r.title, artist, title));
  return hit ? (hit.album.cover_big || hit.album.cover_xl) : '';
}

/**
 * Cover URL of a song: { url, source: 'itunes' | 'deezer' } when found, { url: '' } when both
 * services answered without a match (cached), { url: '', error } when none could be reached
 * (not cached: retried later). Never throws.
 */
export async function lookupCover(artist, title, { fetchImpl = fetch, timeoutMs = 4000, now = Date.now() } = {}) {
  artist = stripTitleJunk(artist);   // "Ton e-toile +l [7l3B]" → "Ton e-toile": the junk made every search miss
  title = stripTitleJunk(title);
  const key = `${normalizeName(artist)}|${normalizeName(title)}`;
  if (key === '|') return { url: '' };
  const c = cache.get(key);
  if (c && now - c.at < (c.result.url ? HIT_TTL_MS : MISS_TTL_MS)) return c.result;
  const errors = [];
  let result = null;
  for (const [source, search] of [['itunes', searchItunes], ['deezer', searchDeezer]]) {
    try {
      const url = await search(fetchImpl, artist, title, timeoutMs);
      if (url) { result = { url, source }; break; }
    } catch (err) {
      errors.push(`${source}: ${err?.name === 'AbortError' ? 'timeout' : String(err?.message || err)}`);
    }
  }
  if (!result && errors.length === 2) return { url: '', error: errors.join(', ') };
  result = result || { url: '' };
  cache.delete(key);
  cache.set(key, { at: now, result });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return result;
}

export function _clearCoverCache() { cache.clear(); }   // tests
