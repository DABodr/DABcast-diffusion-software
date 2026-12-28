// Tests for the DLS / DL+ decoder of the ZMQ / EDI direct inputs (padMonitor.js).
// No socket is opened: the monitor is fed with ETI bytes directly.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  ETI_FRAME_LEN, crcCcitt, fireCode, parseEtiFrame, splitSuperframe, superframeFormat, extractPad, decodeDabText,
  createPadDecoder, createSuperframeSync, createPadMonitor, createMotAssembler,
} from '../src/padMonitor.js';

// ── Test encoders (the other way round) ──
const XPAD_LENS = [4, 6, 8, 12, 16, 24, 32, 48];
const withCrc = (bytes) => { const b = Buffer.from(bytes); const c = crcCcitt(b, 0, b.length); return Buffer.concat([b, Buffer.from([c >> 8, c & 0xFF])]); };

// DL data groups of a label: segments of up to 16 bytes (EN 300 401 §7.4.5.2)
function dlGroups(text, { toggle = 0, charset = 15 } = {}) {
  const raw = charset === 15 ? Buffer.from(text, 'utf8') : Buffer.from(text, 'latin1');
  const segs = [];
  for (let i = 0; i < raw.length || i === 0; i += 16) segs.push(raw.subarray(i, i + 16));
  return segs.map((chars, n) => {
    const first = n === 0, last = n === segs.length - 1;
    return withCrc([(toggle << 7) | (first << 6) | (last << 5) | (chars.length - 1), first ? charset << 4 : n << 4, ...chars]);
  });
}
// DL Plus tags command (TS 102 980): tags = [[type, start, length]]
function dlPlusGroup(tags, { link = 0, running = true } = {}) {
  const body = [((tags.length - 1) & 0x03) | (running ? 0x04 : 0), ...tags.flatMap(([t, s, l]) => [t, s, l - 1])];
  return withCrc([0x60 | 0x10 | 0x02, (link << 7) | (body.length - 1), ...body]);
}
const removeLabelGroup = (toggle = 0) => withCrc([(toggle << 7) | 0x10 | 0x01, 0x00]);

// PAD (as in the AU's data stream element) carrying one data subfield, variable size X-PAD
function padWith(group, type, { ci = true } = {}) {
  const idx = XPAD_LENS.findIndex((l) => l >= group.length);
  const sub = Buffer.alloc(XPAD_LENS[idx]);
  group.copy(sub);
  const xpad = ci ? Buffer.concat([Buffer.from([(idx << 5) | type, 0x00]), sub]) : sub;
  return Buffer.concat([Buffer.from(xpad).reverse(), Buffer.from([0x20, ci ? 0x02 : 0x00])]);
}
// AU with optional PAD + fake audio + CRC
function au(pad, size = 200) {
  const b = Buffer.alloc(size);
  let o = 0;
  if (pad) { b[o++] = 0x80; b[o++] = pad.length; pad.copy(b, o); o += pad.length; }
  for (; o < size - 2; o++) b[o] = (o * 31) & 0xFF;
  const c = crcCcitt(b, 0, size - 2); b[size - 2] = c >> 8; b[size - 1] = c & 0xFF;
  return b;
}
// DAB+ superframe of 48 kbps HE-AAC (3 AUs) from up to 3 PADs
function superframe(pads, kbps = 48) {
  const s = kbps / 8, sf = Buffer.alloc(120 * s), audio = 110 * s;
  sf[2] = 0b01100000;
  const per = Math.floor((audio - 6) / 3), starts = [6, 6 + per, 6 + 2 * per, audio];
  sf[3] = starts[1] >> 4; sf[4] = ((starts[1] & 0xF) << 4) | (starts[2] >> 8); sf[5] = starts[2] & 0xFF;
  for (let i = 0; i < 3; i++) au(pads[i], starts[i + 1] - starts[i]).copy(sf, starts[i]);
  const f = fireCode(sf, 2, 11); sf[0] = f >> 8; sf[1] = f & 0xFF;
  return sf;
}
// ETI frame (mode I, FIC present) carrying the given sub-channel bytes: [[scid, bytes]]
let fct = 0;
function etiFrame(streams) {
  const f = Buffer.alloc(ETI_FRAME_LEN, 0x55);
  f[0] = 0xFF; f.writeUIntBE(fct % 2 ? 0xF8C549 : 0x073AB6, 1, 3);
  f[4] = fct++ % 250; f[5] = 0x80 | streams.length; f[6] = 1 << 3;
  let o = 8 + 4 * streams.length + 4 + 96;
  streams.forEach(([scid, bytes], i) => {
    const stl = bytes.length / 8;
    f[8 + 4 * i] = scid << 2; f[10 + 4 * i] = stl >> 8; f[11 + 4 * i] = stl & 0xFF;
    bytes.copy(f, o); o += bytes.length;
  });
  return f;
}
// ETI frames of one sub-channel from a list of superframes (5 frames each)
const etiOf = (sfs, scid = 1, other = null) => Buffer.concat(sfs.flatMap((sf) => {
  const n = sf.length / 5;
  return [0, 1, 2, 3, 4].map((k) => etiFrame([...(other ? [[other, Buffer.alloc(n, 0xAA)]] : []), [scid, sf.subarray(k * n, (k + 1) * n)]]));
}));
const monitorFor = (services) => {
  const m = createPadMonitor({ getTargets: () => ({ port: 1, services }), connect: () => ({ on() {}, destroy() {} }) });
  m.sync();
  return m;
};

describe('padMonitor — CRCs and framing', () => {
  it('CRC-16 CCITT of DAB (check value of "123456789" = 0xD64E)', () => {
    assert.equal(crcCcitt(Buffer.from('123456789'), 0, 9), 0xD64E);
  });

  it('parses the sub-channels of an ETI frame, null when out of sync', () => {
    const f = etiFrame([[3, Buffer.alloc(16, 1)], [7, Buffer.alloc(144, 2)]]);
    const eti = parseEtiFrame(f);
    assert.deepEqual([...eti.streams.keys()], [3, 7]);
    assert.equal(f[eti.streams.get(7).offset], 2);
    assert.equal(eti.streams.get(7).length, 144);
    f[2] = 0;
    assert.equal(parseEtiFrame(f), null);
  });

  it('splits a superframe into its AUs and checks the Fire code', () => {
    const sf = superframe([Buffer.from([1, 2]), null, null]);
    assert.equal(splitSuperframe(sf).length, 3);
    const bad = Buffer.from(sf); bad[5] ^= 0xFF;
    assert.equal(splitSuperframe(bad), null);
  });

  it('skips an AU whose CRC is wrong', () => {
    const sf = superframe([null, null, null]);
    sf[300] ^= 0x01;   // inside the 2nd AU (after the header, before the RS bytes)
    assert.equal(splitSuperframe(sf).length, 2);
  });

  it('finds the PAD of an AU (data stream element), X-PAD byte-reversed back', () => {
    const p = extractPad(au(Buffer.from([9, 8, 7, 0x20, 0x02])));
    assert.deepEqual([...p.xpad], [7, 8, 9]);
    assert.deepEqual([...p.fpad], [0x20, 0x02]);
    assert.equal(extractPad(au(null)), null);
  });

  it('aligns on the superframe even when the stream starts in the middle of one', () => {
    let n = 0;
    const sync = createSuperframeSync(() => { n++; });
    const sfs = [superframe([]), superframe([]), superframe([])];
    const frames = sfs.flatMap((sf) => [0, 1, 2, 3, 4].map((k) => sf.subarray(k * 144, (k + 1) * 144)));
    frames.slice(2).forEach((f) => sync(f));   // first 2 frames missed
    assert.equal(n, 6);                         // 2 complete superframes × 3 AUs
  });
});

describe('padMonitor — character sets', () => {
  it('decodes EBU Latin, UTF-8 and UCS-2', () => {
    assert.equal(decodeDabText(Buffer.from([0x82, 0x64, 0x69, 0x74, 0x68, 0x24]), 0), 'édithł');
    assert.equal(decodeDabText(Buffer.from('Ça va €', 'utf8'), 15), 'Ça va €');
    assert.equal(decodeDabText(Buffer.from([0x00, 0x41, 0x20, 0xAC]), 6), 'A€');
    assert.equal(decodeDabText(Buffer.from('a\nb'), 15), 'ab');   // control codes removed
    assert.equal(decodeDabText(Buffer.from('x'), 4), null);       // not a DL charset
  });
});

describe('padMonitor — Dynamic Label', () => {
  const feed = (dec, groups, type = 2) => groups.map((g) => dec.process(extractPad(au(padWith(g, type))))).some(Boolean);

  it('reassembles a label sent in several segments', () => {
    const dec = createPadDecoder();
    assert.equal(feed(dec, dlGroups('Daft Punk - One More Time (Radio Edit)')), true);
    assert.equal(dec.label.text, 'Daft Punk - One More Time (Radio Edit)');
    assert.equal(feed(dec, dlGroups('Daft Punk - One More Time (Radio Edit)')), false);   // repeated: no change
  });

  it('a data group split over two AUs (continuation without CI list)', () => {
    const dec = createPadDecoder();
    const [g] = dlGroups('Hello DAB+');
    const first = Buffer.concat([Buffer.from([(3 << 5) | 2, 0x00]), g.subarray(0, 12)]);   // CI: 12 bytes, DL start
    const cont = Buffer.alloc(14); g.copy(cont, 0, 12);                                     // same length as the previous X-PAD
    dec.process(extractPad(au(Buffer.concat([first.reverse(), Buffer.from([0x20, 0x02])]))));
    dec.process(extractPad(au(Buffer.concat([cont.reverse(), Buffer.from([0x20, 0x00])]))));
    assert.equal(dec.label?.text, 'Hello DAB+');
  });

  it('a new toggle replaces the label, remove label empties it', () => {
    const dec = createPadDecoder();
    feed(dec, dlGroups('First song'));
    feed(dec, dlGroups('Second song', { toggle: 1 }));
    assert.equal(dec.label.text, 'Second song');
    feed(dec, [removeLabelGroup(1)]);
    assert.equal(dec.label.text, '');
  });

  it('ignores a segment whose CRC is wrong', () => {
    const dec = createPadDecoder();
    const [g] = dlGroups('Broken');
    g[3] ^= 0x40;
    assert.equal(feed(dec, [g]), false);
    assert.equal(dec.label, null);
  });

  it('DL Plus: artist and title tags of the label (character positions)', () => {
    const dec = createPadDecoder();
    feed(dec, dlGroups('Édith Piaf - La Vie en rose'));
    feed(dec, [dlPlusGroup([[4, 0, 10], [1, 13, 14]])]);
    assert.deepEqual(dec.label.tags, [{ type: 4, text: 'Édith Piaf' }, { type: 1, text: 'La Vie en rose' }]);
  });

  it('DL Plus with Item Running = 0: item tags (artist, title) are not shown, others are', () => {
    const dec = createPadDecoder();
    feed(dec, dlGroups('Pub - www.radio.fr'));
    feed(dec, [dlPlusGroup([[4, 0, 3], [39, 6, 12]], { running: false })]);
    assert.deepEqual(dec.label.tags, [{ type: 39, text: 'www.radio.fr' }]);
  });

  it('DL Plus of another label (link bit ≠ toggle) is not applied', () => {
    const dec = createPadDecoder();
    feed(dec, dlGroups('Old - Song'));
    feed(dec, [dlPlusGroup([[4, 0, 3]], { link: 1 })]);
    assert.deepEqual(dec.label.tags, []);
  });
});

describe('padMonitor — monitor', () => {
  it('decodes the DLS of the targeted sub-channels only, from any chunking', () => {
    const groups = [...dlGroups('Artist - Title'), dlPlusGroup([[4, 0, 6], [1, 9, 5]])];
    const sfs = [];
    for (let i = 0; i < groups.length; i += 3) sfs.push(superframe(groups.slice(i, i + 3).map((g) => padWith(g, 2))));
    const eti = etiOf([superframe([]), ...sfs, superframe([])], 4, 2);
    const m = monitorFor([{ id: '0xF00D', subchId: 4 }]);
    for (let p = 0; p < eti.length; p += 777) m._data(eti.subarray(p, p + 777));
    const st = m.state().services['0xF00D'];
    assert.equal(st.dls, 'Artist - Title');
    assert.equal(st.artist, 'Artist');
    assert.equal(st.title, 'Title');
    assert.equal(st.receiving, true);
    assert.deepEqual(st.audio, superframeFormat([0, 0, 0b01100000]));
  });

  it('audio format of the superframe header (dac_rate, sbr, channel mode, ps)', () => {
    const f = (b) => { const a = superframeFormat([0, 0, b]); return `${a.codec} ${a.sampleRateHz} ${a.channels}`; };
    assert.equal(f(0b01110000), 'HE-AAC v1 (SBR) 48000 2');
    assert.equal(f(0b01101000), 'HE-AAC v2 (PS) 48000 2');
    assert.equal(f(0b01010000), 'AAC-LC 48000 2');
    assert.equal(f(0b00000000), 'AAC-LC 32000 1');
  });

  it('no audio format for an input without data (frames of zeros)', () => {
    const got = [];
    const sync = createSuperframeSync(() => {}, (x) => got.push(x));
    for (let i = 0; i < 5; i++) sync(Buffer.alloc(264));
    assert.deepEqual(got, [null]);
  });

  it('resyncs after garbage and never throws on random bytes', () => {
    const m = monitorFor([{ id: 'a', subchId: 1 }]);
    const eti = etiOf([...dlGroups('Resync OK').map((g) => superframe([padWith(g, 2)])), superframe([])]);
    for (let i = 0; i < 50; i++) m._data(Buffer.from(Array.from({ length: 3000 }, () => Math.floor(Math.random() * 256))));
    m._data(eti);
    assert.equal(m.state().services.a.dls, 'Resync OK');
    assert.ok(m._stats().resyncs > 0);
  });

  it('decodes a real stream: odr-padenc 3.0 PAD multiplexed by odr-dabmux 4.4 (ETI fixture)', () => {
    // fixture: 250 ETI frames, two DAB+ 48 kbps sub-channels (ids 1 and 2) carrying the PAD that
    // odr-padenc produced from a DABcast DLS file (DL+ on), its text converted to EBU Latin
    const file = fileURLToPath(new URL('./fixtures/eti-dls-dlplus.eti.gz', import.meta.url));
    const eti = zlib.gunzipSync(fs.readFileSync(file));
    const m = monitorFor([{ id: 's1', subchId: 1 }, { id: 's2', subchId: 2 }]);
    m._data(eti);
    for (const id of ['s1', 's2']) {
      const st = m.state().services[id];
      assert.equal(st.dls, 'Édith Piaf - La Vie en rose');
      assert.deepEqual(st.tags.map((t) => t.type), [4, 1]);
      assert.deepEqual(st.audio, { codec: 'HE-AAC v1 (SBR)', sampleRateHz: 48000, channels: 1 });
    }
    assert.equal(m._stats().resyncs, 0);
  });

  it('stops and forgets everything when there is no direct service on air', () => {
    let targets = { port: 1, services: [{ id: 'a', subchId: 1 }] };
    let destroyed = 0;
    const m = createPadMonitor({ getTargets: () => targets, connect: () => ({ on() {}, destroy() { destroyed++; } }) });
    m.sync();
    assert.equal(m.state().connected, true);
    targets = null;
    m.sync();
    assert.equal(destroyed, 1);
    assert.deepEqual(m.state(), { connected: false, services: {} });
  });
});

// MOT data group (header mode): type 3 = header, 4 = body; segment number, TransportId, CRC
function motGroup(type, tid, segNum, last, data) {
  return withCrc([0x40 | 0x20 | 0x10 | type, 0x00, (last ? 0x80 : 0) | (segNum >> 8), segNum & 0xFF,
    0x10 | 0x02, tid >> 8, tid & 0xFF, (data.length >> 8) & 0x1F, data.length & 0xFF, ...data]);
}
// MOT header core: body size, header size 7, content type / subtype (2/1 = JFIF)
const motHeader = (bodySize, ct = 2, sub = 1) => Buffer.from([bodySize >> 20, (bodySize >> 12) & 0xFF, (bodySize >> 4) & 0xFF,
  (bodySize & 0x0F) << 4, 0x03, 0x80 | (ct << 1) | (sub >> 8), sub & 0xFF]);

describe('padMonitor — MOT slideshow', () => {
  const jpeg = (n, fill) => Buffer.concat([Buffer.from([0xFF, 0xD8]), Buffer.alloc(n - 2, fill)]);

  it('reassembles a slide whose segments arrive out of order, once', () => {
    const files = [];
    const mot = createMotAssembler((f) => files.push(f));
    const img = jpeg(250, 7);
    mot.dataGroup(motGroup(4, 0x1234, 1, false, img.subarray(100, 200)));
    mot.dataGroup(motGroup(4, 0x1234, 2, true, img.subarray(200)));
    mot.dataGroup(motGroup(3, 0x1234, 0, true, motHeader(img.length)));
    assert.equal(files.length, 0);
    mot.dataGroup(motGroup(4, 0x1234, 0, false, img.subarray(0, 100)));
    assert.equal(files.length, 1);
    assert.ok(files[0].data.equals(img));
    assert.equal(files[0].contentType, 2);
    for (const k of [0, 1, 2]) mot.dataGroup(motGroup(4, 0x1234, k, k === 2, img.subarray(k * 100, k * 100 + 100)));
    assert.equal(files.length, 2);   // each repetition is reassembled (the decoder drops identical ones)
    assert.ok(files[1].data.equals(img));
  });

  it('a TransportId reused for another picture with the same header is delivered again', () => {
    const files = [];
    const mot = createMotAssembler((f) => files.push(f));
    const a = jpeg(50, 1), b = jpeg(50, 2);
    mot.dataGroup(motGroup(3, 1, 0, true, motHeader(a.length)));
    mot.dataGroup(motGroup(4, 1, 0, true, a));
    mot.dataGroup(motGroup(3, 1, 0, true, motHeader(b.length)));
    mot.dataGroup(motGroup(4, 1, 0, true, b));
    assert.equal(files.length, 2);
    assert.ok(files[1].data.equals(b));
  });

  it('drops an object whose segments exceed the size limit, header or not', () => {
    const files = [];
    const mot = createMotAssembler((f) => files.push(f));
    const img = jpeg(200, 4);
    mot.dataGroup(motGroup(4, 5, 1, true, img.subarray(100)));
    const junk = Buffer.alloc(8000, 0xAA);
    for (let k = 2; k < 80; k++) mot.dataGroup(motGroup(4, 5, k, false, junk));   // 624 kB > limit
    mot.dataGroup(motGroup(3, 5, 0, true, motHeader(img.length)));
    mot.dataGroup(motGroup(4, 5, 0, false, img.subarray(0, 100)));
    assert.equal(files.length, 0);   // segment 1 was dropped with the oversized object
    mot.dataGroup(motGroup(4, 5, 1, true, img.subarray(100)));
    assert.equal(files.length, 1);
  });

  it('a TransportId reused for another picture (encoder restarted) is delivered again', () => {
    const files = [];
    const mot = createMotAssembler((f) => files.push(f));
    const a = jpeg(50, 1), b = jpeg(60, 2);
    mot.dataGroup(motGroup(3, 1, 0, true, motHeader(a.length)));
    mot.dataGroup(motGroup(4, 1, 0, true, a));
    mot.dataGroup(motGroup(3, 1, 0, true, motHeader(b.length)));
    mot.dataGroup(motGroup(4, 1, 0, true, b));
    assert.deepEqual(files.map((f) => f.data.length), [50, 60]);
  });

  it('ignores a data group whose CRC is wrong', () => {
    const files = [];
    const mot = createMotAssembler((f) => files.push(f));
    const img = jpeg(40, 3);
    mot.dataGroup(motGroup(3, 9, 0, true, motHeader(img.length)));
    const g = motGroup(4, 9, 0, true, img); g[12] ^= 0xFF;
    mot.dataGroup(g);
    assert.equal(files.length, 0);
  });

  it('decodes the slide and the DLS sent by odr-padenc 3.0 (real PAD fixture), through ETI', () => {
    // fixture: 200 PAD frames (58 bytes, length-prefixed) requested from odr-padenc 3.0 with one
    // 320x240 JPEG slide (9469 bytes once processed by odr-padenc) and a DABcast DLS file
    const raw = fs.readFileSync(fileURLToPath(new URL('./fixtures/padenc-sls-dls.pad', import.meta.url)));
    const pads = [];
    for (let i = 0; i < raw.length;) { const n = raw[i]; pads.push(n ? raw.subarray(i + 1, i + 1 + n) : null); i += 1 + n; }
    const sfs = [];
    for (let i = 0; i < pads.length; i += 3) sfs.push(superframe(pads.slice(i, i + 3)));
    sfs.push(superframe([]));
    const m = monitorFor([{ id: 'x', subchId: 5 }]);
    m._data(etiOf(sfs, 5, 1));
    const st = m.state().services.x;
    assert.equal(st.dls, 'Edith Piaf - La Vie en rose');
    assert.deepEqual(st.slide && { mime: st.slide.mime, size: st.slide.size }, { mime: 'image/jpeg', size: 9469 });
    const sl = m.getSlide('x');
    assert.deepEqual([...sl.data.subarray(0, 2)], [0xFF, 0xD8]);
    assert.deepEqual([...sl.data.subarray(-2)], [0xFF, 0xD9]);
  });
});
