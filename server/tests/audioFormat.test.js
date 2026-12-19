import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAudioFormat, formatAudioLine } from '../src/audioFormat.js';

// MPEG-1 Layer III frame: 128 kbps, 44.1 kHz, joint stereo → 417 bytes
function mp3Frame({ sri = 0, mono = false } = {}) {
  const rate = [44100, 48000, 32000][sri];
  const len = Math.floor((144 * 128000) / rate);
  const f = Buffer.alloc(len);
  f[0] = 0xFF; f[1] = 0xFB; f[2] = (9 << 4) | (sri << 2); f[3] = mono ? 0xC0 : 0x40;
  return f;
}
// ADTS frame, AAC-LC profile, given sample rate index and channel config
function adtsFrame(sfi, ch, len = 200) {
  const f = Buffer.alloc(len);
  f[0] = 0xFF; f[1] = 0xF1; f[2] = (1 << 6) | (sfi << 2) | (ch >> 2);
  f[3] = ((ch & 3) << 6) | ((len >> 11) & 3); f[4] = (len >> 3) & 0xFF; f[5] = ((len & 7) << 5) | 0x1F; f[6] = 0xFC;
  return f;
}

test('MP3: sample rate and channels from two frames in a row', () => {
  const b = Buffer.concat([Buffer.from('junk-before-sync'), mp3Frame(), mp3Frame(), mp3Frame()]);
  assert.deepEqual(parseAudioFormat(b), { codec: 'MP3', sampleRate: 44100, channels: 2 });
  assert.equal(formatAudioLine(parseAudioFormat(b)), 'MP3 44.1 kHz stereo');
  const m = parseAudioFormat(Buffer.concat([mp3Frame({ sri: 1, mono: true }), mp3Frame({ sri: 1, mono: true })]));
  assert.equal(formatAudioLine(m), 'MP3 48 kHz mono');
});

test('a lone sync word is not taken for a frame', () => {
  const b = Buffer.alloc(4000, 0x11);
  mp3Frame().copy(b, 100, 0, 4);   // header only, no second frame where it should be
  assert.equal(parseAudioFormat(b), null);
  assert.equal(parseAudioFormat(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n')), null);
  assert.equal(parseAudioFormat(null), null);
});

test('AAC ADTS: LC at 48 kHz, HE-AAC (24 kHz core), HE-AAC v2 (mono core + PS)', () => {
  const lc = parseAudioFormat(Buffer.concat([adtsFrame(3, 2), adtsFrame(3, 2)]));
  assert.equal(formatAudioLine(lc), 'AAC 48 kHz stereo');
  const he = parseAudioFormat(Buffer.concat([adtsFrame(6, 2), adtsFrame(6, 2)]));
  assert.equal(formatAudioLine(he), 'HE-AAC 48 kHz stereo (24 kHz core)');
  const v2 = parseAudioFormat(Buffer.concat([adtsFrame(7, 1), adtsFrame(7, 1)]));
  assert.equal(formatAudioLine(v2), 'HE-AAC v2 44.1 kHz stereo (22.05 kHz mono core + PS)');
});

test('Ogg Opus / Vorbis identification headers', () => {
  const opus = Buffer.alloc(80); opus.write('OggS', 0); opus.write('OpusHead', 28); opus[37] = 2; opus.writeUInt32LE(44100, 40);
  assert.equal(formatAudioLine(parseAudioFormat(opus)), 'Opus 48 kHz stereo (source 44.1 kHz)');
  const vorbis = Buffer.alloc(80); vorbis.write('OggS', 0); vorbis.write('\x01vorbis', 28, 'latin1'); vorbis[39] = 2; vorbis.writeUInt32LE(32000, 40);
  assert.equal(formatAudioLine(parseAudioFormat(vorbis)), 'Vorbis 32 kHz stereo');
});
