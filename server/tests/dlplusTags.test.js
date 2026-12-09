// DL+ tags written for odr-padenc: "<type> <start> <length marker>" where the length marker is the
// length − 1 (ETSI TS 102 980) and positions count characters of the EBU Latin text odr-padenc sends
// (it converts the UTF-8 DLS file, one byte per character), not UTF-8 bytes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDlPlusFileContent, buildDlPlusForText, parseNowPlaying } from '../src/utils/dlplus.js';

const tags = (content) => (content.match(/^DL_PLUS_TAG=.*$/gm) || []);
const payload = (content) => content.split('##### parameters } #####\n')[1];
// what a receiver shows for each tag: text.substr(start, marker + 1), over the characters
const decode = (content) => {
  const text = Array.from(payload(content));
  return tags(content).map((l) => {
    const [type, start, marker] = l.slice('DL_PLUS_TAG='.length).split(' ').map(Number);
    return [type, text.slice(start, start + marker + 1).join('')];
  });
};

describe('DL+ tags — length marker and EBU Latin positions', () => {
  it('"Artist - Title": length marker = length − 1 (no extra space after the artist)', () => {
    const c = buildDlPlusFileContent({ artist: 'Edith Piaf', title: 'La Vie en rose' });
    assert.deepEqual(tags(c), ['DL_PLUS_TAG=4 0 9', 'DL_PLUS_TAG=1 13 13']);
    assert.deepEqual(decode(c), [[4, 'Edith Piaf'], [1, 'La Vie en rose']]);
  });

  it('accents count as one character, in bytes mode (default) and chars mode', () => {
    for (const offsetMode of ['bytes', 'chars']) {
      const c = buildDlPlusFileContent({ artist: 'Édith Piaf', title: 'La Vie en rose', offsetMode });
      assert.deepEqual(tags(c), ['DL_PLUS_TAG=4 0 9', 'DL_PLUS_TAG=1 13 13'], offsetMode);
      assert.deepEqual(decode(c), [[4, 'Édith Piaf'], [1, 'La Vie en rose']], offsetMode);
    }
  });

  it('accents in artist and title', () => {
    const c = buildDlPlusFileContent({ artist: 'Hélène Ségara', title: 'Il y a trop de gens qui t’aiment' });
    assert.deepEqual(decode(c), [[4, 'Hélène Ségara'], [1, 'Il y a trop de gens qui t’aiment']]);
    assert.deepEqual(tags(c), ['DL_PLUS_TAG=4 0 12', 'DL_PLUS_TAG=1 16 31']);
  });

  it('free DLS text with accents', () => {
    const c = buildDlPlusForText({ text: 'Sur Radio Été : Édith Piaf — La Vie en rose', artist: 'Édith Piaf', title: 'La Vie en rose' });
    assert.deepEqual(decode(c), [[4, 'Édith Piaf'], [1, 'La Vie en rose']]);
  });

  it('a title cut away by the length limit gets no tag pointing past the text', () => {
    const c = buildDlPlusFileContent({ artist: 'x'.repeat(126), title: 'Titre', maxPayloadLen: 128 });
    assert.ok(decode(c).every(([, s]) => s.length > 0));
    assert.ok(!tags(c).some((t) => t.startsWith('DL_PLUS_TAG=1')));
  });
});

describe('parseNowPlaying: loose separators', () => {
  it('" - " first, then a spaced en / em dash, then a dash spaced on one side only', () => {
    assert.deepEqual(parseNowPlaying('B movie - Nowhere girl'), { artist: 'B movie', title: 'Nowhere girl' });
    assert.deepEqual(parseNowPlaying('B movie- Nowhere girl'), { artist: 'B movie', title: 'Nowhere girl' });
    assert.deepEqual(parseNowPlaying('B movie -Nowhere girl'), { artist: 'B movie', title: 'Nowhere girl' });
    assert.deepEqual(parseNowPlaying('a-ha – Take On Me'), { artist: 'a-ha', title: 'Take On Me' });
    assert.deepEqual(parseNowPlaying('Jay-Z- Empire State'), { artist: 'Jay-Z', title: 'Empire State' });
    assert.deepEqual(parseNowPlaying('Artist - Song -Remix'), { artist: 'Artist', title: 'Song -Remix' });   // " - " wins
  });

  it('a dash with no space is never a separator: no DL+ rather than a wrong artist', () => {
    for (const t of ['B movie-Nowhere girl', 'Anti-Hero', 'Jay-Z', '- Intro', 'Outro -', 'RADIO RADIO NETWORK']) {
      assert.equal(parseNowPlaying(t).artist, '', t);
    }
  });

  it('the DLS goes on air rewritten as "Artist - Title" with its tags', () => {
    const { artist, title } = parseNowPlaying('B movie- Nowhere girl');
    const out = buildDlPlusFileContent({ artist, title, url: '', offsetMode: 'chars', maxPayloadLen: 128 });
    assert.match(out, /^B movie - Nowhere girl$/m);
    assert.deepEqual(tags(out), ['DL_PLUS_TAG=4 0 6', 'DL_PLUS_TAG=1 10 11']);
  });
});
