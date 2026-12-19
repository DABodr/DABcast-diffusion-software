// Audio format of a web stream, read from the first bytes of its body ('Test' button of the
// service dialog): codec, sample rate, channels. Pure, read-only. MP3 / MP2 and AAC (ADTS) are
// recognised on two frames in a row (a lone sync word in random bytes is not enough); Ogg Opus /
// Vorbis from their identification header. Anything else (HLS playlist, unknown) → null.

const MPEG_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const BR_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BR_V1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const BR_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// MPEG audio frame header at i (layers II / III) → { len, key, rate, channels, kbps, codec } or null
function mpegFrame(b, i) {
  if (i + 4 > b.length || b[i] !== 0xFF || (b[i + 1] & 0xE0) !== 0xE0) return null;
  const ver = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3;
  const bri = b[i + 2] >> 4, sri = (b[i + 2] >> 2) & 3, pad = (b[i + 2] >> 1) & 1;
  if (ver === 1 || (layer !== 1 && layer !== 2) || bri === 0 || bri === 15 || sri === 3) return null;
  const rate = MPEG_RATES[ver][sri];
  const kbps = (ver === 3 ? (layer === 1 ? BR_V1_L3 : BR_V1_L2) : BR_V2)[bri];
  const len = Math.floor(((layer === 1 && ver !== 3 ? 72 : 144) * kbps * 1000) / rate) + pad;
  return { len, key: (b[i + 1] << 8) | (b[i + 2] & 0x0C), rate, channels: (b[i + 3] >> 6) === 3 ? 1 : 2, kbps, codec: layer === 1 ? 'MP3' : 'MP2' };
}
// AAC ADTS header at i → { len, key, core, channels, profile } or null
function adtsFrame(b, i) {
  if (i + 7 > b.length || b[i] !== 0xFF || (b[i + 1] & 0xF6) !== 0xF0) return null;
  const sfi = (b[i + 2] >> 2) & 0x0F;
  const len = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
  if (sfi >= ADTS_RATES.length || len < 7) return null;
  const ch = ((b[i + 2] & 1) << 2) | (b[i + 3] >> 6);
  return { len, key: (b[i + 2] & 0xFD) | ((b[i + 3] & 0xC0) << 8), core: ADTS_RATES[sfi], channels: ch, profile: b[i + 2] >> 6 };
}

export function parseAudioFormat(buf) {
  if (!buf || buf.length < 8) return null;
  const b = buf;
  // Ogg: identification header of the first logical stream
  const ogg = b.indexOf('OggS');
  if (ogg >= 0) {
    const opus = b.indexOf('OpusHead', ogg);
    if (opus >= 0 && opus + 16 <= b.length) {
      return { codec: 'Opus', sampleRate: 48000, channels: b[opus + 9], sourceRate: b.readUInt32LE(opus + 12) || null };
    }
    const vorbis = b.indexOf('\x01vorbis', ogg);
    if (vorbis >= 0 && vorbis + 16 <= b.length) return { codec: 'Vorbis', sampleRate: b.readUInt32LE(vorbis + 12), channels: b[vorbis + 11] };
  }
  for (let i = 0; i + 8 < b.length; i++) {
    if (b[i] !== 0xFF) continue;
    const a = adtsFrame(b, i);
    if (a) {
      const n = adtsFrame(b, i + a.len);
      if (n && n.key === a.key) {
        // HE-AAC carries SBR implicitly: the ADTS header gives the core rate, the decoder doubles it.
        // A core rate of 24 kHz or less in a web stream is in practice HE-AAC (plain AAC-LC at 22 kHz is rare).
        const he = a.core <= 24000;
        // HE-AAC v2 (Parametric Stereo) also hides its stereo: the header says mono, the decoder outputs stereo
        const ps = he && a.channels === 1;
        return { codec: ps ? 'HE-AAC v2' : he ? 'HE-AAC' : 'AAC', sampleRate: he ? a.core * 2 : a.core, coreRate: he ? a.core : undefined, channels: ps ? 2 : a.channels || null, psLikely: ps || undefined };
      }
    }
    const m = mpegFrame(b, i);
    if (m) {
      const n = mpegFrame(b, i + m.len);
      if (n && n.key === m.key) return { codec: m.codec, sampleRate: m.rate, channels: m.channels };
    }
  }
  return null;
}

// one line for the Test message: "MP3 44.1 kHz stereo", "HE-AAC 48 kHz stereo (24 kHz core)",
// "HE-AAC v2 48 kHz stereo (24 kHz mono core + PS)"
export function formatAudioLine(f) {
  if (!f || !f.sampleRate) return '';
  const khz = (r) => `${String(Number((r / 1000).toFixed(3)))} kHz`;
  const ch = f.channels === 1 ? ' mono' : f.channels === 2 ? ' stereo' : f.channels ? ` ${f.channels} ch` : '';
  const extra = f.coreRate ? ` (${khz(f.coreRate)}${f.psLikely ? ' mono' : ''} core${f.psLikely ? ' + PS' : ''})` : f.codec === 'Opus' && f.sourceRate && f.sourceRate !== 48000 ? ` (source ${khz(f.sourceRate)})` : '';
  return `${f.codec} ${khz(f.sampleRate)}${ch}${extra}`;
}
