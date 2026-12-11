import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeName, splitArtistTitle, namesMatch, lookupCover, _clearCoverCache } from '../src/coverLookup.js';

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// fake fetch: answers by host, records the calls
function fakeFetch({ itunes, deezer }) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    if (url.startsWith('https://itunes.apple.com/')) return typeof itunes === 'function' ? itunes(url) : json(itunes);
    if (url.startsWith('https://api.deezer.com/')) return typeof deezer === 'function' ? deezer(url) : json(deezer);
    throw new Error('unexpected ' + url);
  };
  f.calls = calls;
  return f;
}
const itunesHit = (artistName, trackName) => ({ results: [{ artistName, trackName, artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/a/b/100x100bb.jpg' }] });
const deezerHit = (name, title) => ({ data: [{ title, artist: { name }, album: { cover_big: 'https://e-cdns-images.dzcdn.net/images/cover/x/500x500.jpg' } }] });

test('normalizeName: case, accents, brackets, feat, leading "The"', () => {
  assert.equal(normalizeName('The Manhattan Transfer'), 'manhattan transfer');
  assert.equal(normalizeName("Chanson D'Amour"), 'chanson d amour');
  assert.equal(normalizeName('Reality (feat. Janieck Devy) [Radio Edit]'), 'reality');
  assert.equal(normalizeName('Café Del Mar feat. X'), 'cafe del mar');
});

test('splitArtistTitle: first " - ", dashes, nothing to split', () => {
  assert.deepEqual(splitArtistTitle('Frank Sinatra - Summer Wind'), { artist: 'Frank Sinatra', title: 'Summer Wind' });
  assert.deepEqual(splitArtistTitle('AC/DC – Back In Black - Live'), { artist: 'AC/DC', title: 'Back In Black - Live' });
  assert.equal(splitArtistTitle('RADIO RADIO NETWORK'), null);
  assert.equal(splitArtistTitle('Jay-Z'), null);   // hyphen without spaces
  assert.deepEqual(splitArtistTitle('B movie- Nowhere girl'), { artist: 'B movie', title: 'Nowhere girl' });   // spaced on one side
  assert.equal(splitArtistTitle('B movie-Nowhere girl'), null);
  assert.equal(splitArtistTitle(''), null);
});

test('namesMatch: same song with usual variations, different songs refused', () => {
  assert.ok(namesMatch('The Manhattan Transfer', "Chanson d'Amour", 'Manhattan Transfer', "Chanson D'amour"));
  assert.ok(namesMatch('Lost Frequencies', 'Reality (feat. Janieck Devy)', 'Lost Frequencies', 'Reality'));
  assert.ok(namesMatch('Michel Camilo & Tomatito', 'From Within', 'Michel Camilo', 'From Within'));
  assert.ok(namesMatch('Frank Sinatra', 'Summer Wind (Remastered 2008)', 'FRANK SINATRA', 'summer wind'));
  assert.equal(namesMatch('Frank Sinatra', 'My Way', 'Frank Sinatra', 'Summer Wind'), false);
  assert.equal(namesMatch('Tribute Band', 'Summer Wind', 'Frank Sinatra', 'Summer Wind'), false);
  assert.equal(namesMatch('Frank Sinatra', 'Summer Wind', '', 'Summer Wind'), false);
});

test('lookupCover: iTunes hit → 600x600 artwork, Deezer not asked', async () => {
  _clearCoverCache();
  const f = fakeFetch({ itunes: itunesHit('Frank Sinatra', 'Summer Wind'), deezer: { data: [] } });
  const r = await lookupCover('Frank Sinatra', 'Summer Wind', { fetchImpl: f });
  assert.deepEqual(r, { url: 'https://is1-ssl.mzstatic.com/image/thumb/a/b/600x600bb.jpg', source: 'itunes' });
  assert.equal(f.calls.length, 1);
});

test('lookupCover: iTunes without a match → Deezer fallback', async () => {
  _clearCoverCache();
  const f = fakeFetch({ itunes: itunesHit('Someone Else', 'Other Song'), deezer: deezerHit('Marchio Bossa', 'E un giorno') });
  const r = await lookupCover('Marchio Bossa', 'E un giorno', { fetchImpl: f });
  assert.equal(r.source, 'deezer');
  assert.match(r.url, /dzcdn\.net/);
  assert.match(decodeURIComponent(f.calls[1]), /artist:"Marchio Bossa" track:"E un giorno"/);
});

test('lookupCover: iTunes down → Deezer; no match anywhere → empty, cached', async () => {
  _clearCoverCache();
  const down = fakeFetch({ itunes: () => json({}, 503), deezer: deezerHit('A', 'Song') });
  assert.equal((await lookupCover('A', 'Song', { fetchImpl: down })).source, 'deezer');
  const none = fakeFetch({ itunes: { results: [] }, deezer: { data: [] } });
  assert.deepEqual(await lookupCover('Nobody', 'Nothing', { fetchImpl: none }), { url: '' });
  await lookupCover('Nobody', 'Nothing', { fetchImpl: none });
  assert.equal(none.calls.length, 2, 'the miss is cached: no second search');
});

test('lookupCover: both unreachable → error, not cached (retried)', async () => {
  _clearCoverCache();
  const f = fakeFetch({ itunes: () => { throw new Error('ENOTFOUND'); }, deezer: () => json({ error: { message: 'Quota' } }) });
  const r = await lookupCover('X', 'Y', { fetchImpl: f });
  assert.equal(r.url, '');
  assert.match(r.error, /itunes: ENOTFOUND, deezer: Quota/);
  await lookupCover('X', 'Y', { fetchImpl: f });
  assert.equal(f.calls.length, 4);
});

test('lookupCover: hit cached 24 h, then searched again', async () => {
  _clearCoverCache();
  const f = fakeFetch({ itunes: itunesHit('A', 'Song'), deezer: { data: [] } });
  const t0 = 1_000_000;
  await lookupCover('A', 'Song', { fetchImpl: f, now: t0 });
  await lookupCover('a', 'SONG', { fetchImpl: f, now: t0 + 3600e3 });
  assert.equal(f.calls.length, 1);
  await lookupCover('A', 'Song', { fetchImpl: f, now: t0 + 25 * 3600e3 });
  assert.equal(f.calls.length, 2);
});

test('stripTitleJunk: trailing station codes removed, real title parts kept', async () => {
  const { stripTitleJunk } = await import('../src/utils/dlplus.js');
  assert.equal(stripTitleJunk('Barcella - Ton e-toile +l [7l3B]'), 'Barcella - Ton e-toile');
  assert.equal(stripTitleJunk('Ton e-toile +l [7l3B]'), 'Ton e-toile');
  assert.equal(stripTitleJunk('Artist - Song [a1b2c3]'), 'Artist - Song');
  assert.equal(stripTitleJunk('Artist - Song +X'), 'Artist - Song');
  assert.equal(stripTitleJunk('fontaine dc - Starburster+l'), 'fontaine dc - Starburster');
  assert.equal(stripTitleJunk('Artist - Song+l [7l3B]'), 'Artist - Song');
  for (const keep of ['Artist - Song [Live]', 'Artist - Song [Remix]', 'Artist - Song [2019]', 'Artist - Song (Radio Edit)',
    'Artist - Song [2019 Remaster]', 'C+C Music Factory - Gonna Make You Sweat', 'Artist - C+C', 'Artist - Song+1', 'Artist - Song+', 'Artist - Song [7l3B] (Live)', '[7l3B]', '']) {
    assert.equal(stripTitleJunk(keep), keep);
  }
});

test('namesMatch: title with a lost accent split by a dash ("e-toile" = "étoile")', () => {
  assert.equal(namesMatch('Barcella', 'Ton étoile', 'Barcella', 'Ton e-toile'), true);
  assert.equal(namesMatch('Barcella', 'Ton étoile', 'Barcella', 'Ta toile'), false);
  assert.equal(namesMatch('Fontaines D.C.', 'Starburster', 'Fontaines DC', 'Starburster'), true);
});

test('lookupCover: junk at the end of the title is not searched for', async () => {
  _clearCoverCache();
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ results: [{ artistName: 'Barcella', trackName: 'Ton étoile', artworkUrl100: 'https://x/100x100bb.jpg' }] }) };
  };
  const r = await lookupCover('Barcella', 'Ton e-toile +l [7l3B]', { fetchImpl });
  assert.equal(r.source, 'itunes');
  assert.ok(!decodeURIComponent(urls[0]).includes('7l3B'));
});
