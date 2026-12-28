// DLS / DL+ of the ZMQ / EDI direct inputs, read from what is really multiplexed.
//
// A direct input carries the PAD of its external encoder: DABcast writes no DLS for it. This module
// reads the ETI monitoring output of odr-dabmux (TCP, the same read-only source as the web player
// and Dablin), keeps only the sub-channels of the direct services, and decodes their PAD:
//   ETI frame → sub-channel bytes → DAB+ superframe (5 frames, Fire code) → access units (CRC)
//   → PAD of the AU (data_stream_element) → X-PAD → Dynamic Label data groups (CRC) → DLS + DL+.
// No audio is decoded (no dablin / ffmpeg process): a few bytes per frame, cheap on a Raspberry Pi.
// Reed-Solomon is not applied: the monitoring stream is local and error-free; every block that
// fails its CRC is simply skipped.
// Read-only for the broadcast chain: the socket is always read at full speed and never written to;
// not an ODR chain process (not in processManager / pids.json).
// References: ETSI EN 300 799 (ETI), TS 102 563 (DAB+), EN 300 401 §7.4 (PAD), TS 102 980 (DL+).
import net from 'node:net';

export const ETI_FRAME_LEN = 6144;   // odr-dabmux tcp output: one ETI frame padded to 6144 bytes

// ── CRCs ──
function crc16(buf, start, end, poly, init, xorOut) {
  let crc = init;
  for (let i = start; i < end; i++) {
    crc ^= buf[i] << 8;
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000) ? ((crc << 1) ^ poly) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc ^ xorOut;
}
// CRC-16 CCITT as used by DAB (AUs, data groups): init 0xFFFF, result inverted
export const crcCcitt = (buf, start, end) => crc16(buf, start, end, 0x1021, 0xFFFF, 0xFFFF);
// DAB+ superframe Fire code (TS 102 563 §5.2): over bytes 2..10, stored in bytes 0..1
export const fireCode = (buf, start, end) => crc16(buf, start, end, 0x782F, 0, 0);

// ── ETI (EN 300 799): sub-channel streams of one frame ──
// Returns null when the frame is not in sync; else { fct, streams: Map(scid → { offset, length }) }.
export function parseEtiFrame(f) {
  if (!f || f.length < 12) return null;
  const fsync = (f[1] << 16) | (f[2] << 8) | f[3];
  if (fsync !== 0x073AB6 && fsync !== 0xF8C549) return null;
  const fct = f[4];
  const ficf = (f[5] & 0x80) !== 0;
  const nst = f[5] & 0x7F;
  const mid = (f[6] >> 3) & 0x03;
  let offset = 8 + 4 * nst + 4;                         // FC, STC × NST, EOH
  if (ficf) offset += mid === 3 ? 128 : 96;             // FIC: 128 bytes in mode III, 96 otherwise
  const streams = new Map();
  for (let i = 0; i < nst; i++) {
    const p = 8 + 4 * i;
    const scid = f[p] >> 2;
    const length = (((f[p + 2] & 0x03) << 8) | f[p + 3]) * 8;   // STL in 64-bit words
    if (offset + length > f.length) return null;
    streams.set(scid, { offset, length });
    offset += length;
  }
  return { fct, streams };
}

// ── DAB+ superframe (TS 102 563) → access units ──
// sf = 5 consecutive frames of one sub-channel (5 × bitrate × 3 bytes). Returns the AUs whose CRC
// is valid (Buffer views, CRC removed), or null when the Fire code does not match (not aligned).
export function splitSuperframe(sf) {
  if (!sf || sf.length < 120 || sf.length % 120) return null;
  if (fireCode(sf, 2, 11) !== ((sf[0] << 8) | sf[1])) return null;
  const s = sf.length / 120;
  const dacRate = (sf[2] >> 6) & 1;
  const sbr = (sf[2] >> 5) & 1;
  const numAus = dacRate ? (sbr ? 3 : 6) : (sbr ? 2 : 4);
  const starts = [{ 2: 5, 3: 6, 4: 8, 6: 11 }[numAus]];
  const nib = (n) => (n % 2 === 0 ? (sf[3 + (n / 2) * 3] << 4) | (sf[4 + (n / 2) * 3] >> 4)
    : ((sf[4 + ((n - 1) / 2) * 3] & 0x0F) << 8) | sf[5 + ((n - 1) / 2) * 3]);
  for (let i = 1; i < numAus; i++) starts.push(nib(i - 1));
  starts.push(110 * s);                                 // the RS parity bytes follow the audio part
  const aus = [];
  for (let i = 0; i < numAus; i++) {
    const a = starts[i], b = starts[i + 1];
    if (!(b > a + 2) || b > 110 * s) continue;
    if (crcCcitt(sf, a, b - 2) !== ((sf[b - 2] << 8) | sf[b - 1])) continue;
    aus.push(sf.subarray(a, b - 2));
  }
  return aus;
}

// Audio format written in the superframe header (TS 102 563 §5.2): what the external encoder really sends
export function superframeFormat(sf) {
  const b = sf[2], sbr = !!(b & 0x20), ps = !!(b & 0x08);
  return { codec: ps ? 'HE-AAC v2 (PS)' : sbr ? 'HE-AAC v1 (SBR)' : 'AAC-LC',
    sampleRateHz: b & 0x40 ? 48000 : 32000, channels: (b & 0x10) || ps ? 2 : 1 };   // PS = mono core, stereo output
}

// PAD of an AU: carried in a data_stream_element at the start of the raw data block.
// Returns { xpad, fpad } (xpad in transmission order, i.e. byte-reversed back) or null.
export function extractPad(au) {
  if (!au || au.length < 4 || (au[0] >> 5) !== 4) return null;
  let start = 2, len = au[1];
  if (len === 255) { len += au[2]; start = 3; }
  if (len < 2 || start + len > au.length) return null;
  const pad = au.subarray(start, start + len);
  const xpadLen = len - 2;
  const xpad = Buffer.allocUnsafe(xpadLen);
  for (let i = 0; i < xpadLen; i++) xpad[i] = pad[xpadLen - 1 - i];
  return { xpad, fpad: pad.subarray(xpadLen) };
}

// ── Character sets (TS 101 756) ──
// EBU Latin based repertoire: 0x00-0x1F and 0x7B-0xFF differ from ASCII, as do 0x24 0x5C 0x5E 0x60
const EBU_LOW = '\0ĘĮŲĂĖĎȘȚĊ\0\0ĠĹŻŃąęįųăėďșțċŇĚġĺż\0';
const EBU_HIGH = '«ů»ĽĦáàéèíìóòúùÑÇŞß¡ŸâäêëîïôöûüñçşğıÿĶŅ©ĢĞěňőŐ€£$ĀĒĪŪķņĻģļİńűŰ¿ľ°āēīūÁÀÉÈÍÌÓÒÚÙŘČŠŽÐĿÂÄÊËÎÏÔÖÛÜřčšžđŀÃÅÆŒŷÝÕØÞŊŔĆŚŹŤðãåæœŵýõøþŋŕćśźťħ';
const EBU_MID = { 0x24: 'ł', 0x5C: 'Ů', 0x5E: 'Ł', 0x60: 'Ą' };
export function decodeDabText(raw, charset) {
  // control codes of a label (EN 300 401 §7.4.5.2): null, preferred line break, end of headline, word break
  const ctrl = (c) => c === 0x00 || c === 0x0A || c === 0x0B || c === 0x1F;
  if (charset === 6) {                                      // UCS-2 BE: 2 bytes per character
    let out = '';
    for (let i = 0; i + 1 < raw.length; i += 2) { const c = (raw[i] << 8) | raw[i + 1]; if (!ctrl(c)) out += String.fromCharCode(c); }
    return out;
  }
  const bytes = [...raw].filter((c) => !ctrl(c));
  if (charset === 15) return Buffer.from(bytes).toString('utf8');
  if (charset === 0) {
    let out = '';
    for (const c of bytes) {
      if (c <= 0x1F) out += EBU_LOW[c] === '\0' ? '' : EBU_LOW[c];
      else if (c >= 0x7B) out += EBU_HIGH[c - 0x7B];
      else out += EBU_MID[c] || String.fromCharCode(c);
    }
    return out;
  }
  return null;   // charset not supported
}

// DL+ content types shown by the interface (TS 102 980 Annex A)
export const DLPLUS_TYPES = { 1: 'title', 2: 'album', 4: 'artist', 9: 'band', 33: 'programmeNow' };

// ── MOT slideshow (EN 301 234 + EN 300 401 §5.3.3 MSC data groups, TS 101 499 SLS) ──
// MOT objects of one service, reassembled from their data groups (type 3 = header, 4 = body).
// onFile({ transportId, contentType, contentSubType, data }) once an object is complete.
const MOT_MAX_BODY = 512 * 1024;      // an SLS slide is ≤ 50 kB (Simple Profile); larger = ignored
const MOT_MAX_OBJECTS = 4;            // objects being received at once (oldest dropped)
const MOT_MAX_KEPT = MOT_MAX_BODY + 64 * 1024;   // bytes kept per object (header + body segments)
export function createMotAssembler(onFile) {
  const objects = new Map();          // transportId → { header: Map, headerLast, body: Map, bodyLast, info, bytes }

  const complete = (segs, last) => {
    if (last < 0) return null;
    const parts = [];
    for (let i = 0; i <= last; i++) { const p = segs.get(i); if (!p) return null; parts.push(p); }
    return Buffer.concat(parts);
  };

  function check(tid, o) {
    if (!o.info) {
      const h = complete(o.header, o.headerLast);
      if (!h || h.length < 7) return;
      o.info = {
        bodySize: (h[0] << 20) | (h[1] << 12) | (h[2] << 4) | (h[3] >> 4),
        contentType: (h[5] >> 1) & 0x3F,
        contentSubType: ((h[5] & 0x01) << 8) | h[6],
      };
    }
    if (o.info.bodySize > MOT_MAX_BODY) return;
    const body = complete(o.body, o.bodyLast);
    if (!body || body.length !== o.info.bodySize) return;
    // free the segments and reassemble the next repetition too: a TransportId reused for another
    // picture with the same header (same size) must not keep the old one; identical repetitions
    // are ignored by the caller (byte comparison)
    for (const p of o.body.values()) o.bytes -= p.length;
    o.body = new Map();
    o.bodyLast = -1;
    onFile({ transportId: tid, ...o.info, data: body });
  }

  // One MSC data group (CRC already checked by the caller when present)
  function dataGroup(g) {
    if (!g || g.length < 3) return;
    const crcFlag = !!(g[0] & 0x40);
    if (crcFlag && (g.length < 4 || crcCcitt(g, 0, g.length - 2) !== ((g[g.length - 2] << 8) | g[g.length - 1]))) return;
    const ext = !!(g[0] & 0x80), segFlag = !!(g[0] & 0x20), uaFlag = !!(g[0] & 0x10), type = g[0] & 0x0F;
    if (type !== 3 && type !== 4) return;
    const end = g.length - (crcFlag ? 2 : 0);
    let o = 2 + (ext ? 2 : 0);
    let last = false, segNum = 0;
    if (segFlag) { if (o + 2 > end) return; last = !!(g[o] & 0x80); segNum = ((g[o] & 0x7F) << 8) | g[o + 1]; o += 2; }
    let tid = null;
    if (uaFlag) {
      if (o + 1 > end) return;
      const tidFlag = !!(g[o] & 0x10), li = g[o] & 0x0F;
      o++;
      if (tidFlag && li >= 2 && o + 2 <= end) tid = (g[o] << 8) | g[o + 1];
      o += li;
    }
    if (tid === null || o + 2 > end) return;
    const segSize = ((g[o] & 0x1F) << 8) | g[o + 1];
    o += 2;
    const data = Buffer.from(g.subarray(o, Math.min(end, o + segSize)));
    let obj = objects.get(tid);
    if (!obj) {
      obj = { header: new Map(), headerLast: -1, body: new Map(), bodyLast: -1, info: null, bytes: 0 };
      objects.set(tid, obj);
      while (objects.size > MOT_MAX_OBJECTS) objects.delete(objects.keys().next().value);
    }
    if (type === 3) {
      // the same TransportId reused for another object (odr-padenc restarts its numbering at 0):
      // a different first header segment starts the object again
      if (obj.info && segNum === 0 && obj.header.get(0) && !obj.header.get(0).equals(data)) {
        obj = { header: new Map(), headerLast: -1, body: new Map(), bodyLast: -1, info: null, bytes: 0 };
        objects.set(tid, obj);
      }
      if (obj.info) return;
    } else if (obj.info && obj.info.bodySize > MOT_MAX_BODY) return;     // too large: never kept
    const segs = type === 3 ? obj.header : obj.body;
    const prev = segs.get(segNum);
    obj.bytes += data.length - (prev ? prev.length : 0);
    if (obj.bytes > MOT_MAX_KEPT) { objects.delete(tid); return; }      // oversized / never completed
    segs.set(segNum, data);
    if (last) { if (type === 3) obj.headerLast = segNum; else obj.bodyLast = segNum; }
    check(tid, obj);
  }

  return { dataGroup };
}

// ── X-PAD / Dynamic Label decoder of one service ──
const XPAD_LENS = [4, 6, 8, 12, 16, 24, 32, 48];
// MOT slideshow X-PAD application types: 12 = data group start, 13 = continuation (TS 101 499 / ODR-PadEnc)
const MOT_APPTY = 12;
export function createPadDecoder({ onSlide = null } = {}) {
  let lastCi = null;                  // { type, len } continued by an X-PAD without CI list
  let dg = Buffer.alloc(0);           // DL data group being assembled
  let dlSegs = new Map(), dlToggle = null;
  let plusSegs = new Map(), plusLink = null;
  let label = null;                   // { text, tags: [{ type, text }] } — null = nothing complete yet

  const seg = (d) => ({ toggle: !!(d[0] & 0x80), first: !!(d[0] & 0x40), last: !!(d[0] & 0x20), link: !!(d[1] & 0x80),
    num: (d[0] & 0x40) ? 0 : (d[1] >> 4) & 0x07, prefix: [d[0], d[1]] });
  const complete = (segs) => {
    const parts = [];
    for (let i = 0; i < 8; i++) {
      const s = segs.get(i);
      if (!s) return null;
      parts.push(s);
      if (s.last) return parts;
    }
    return null;
  };

  function buildLabel() {
    const parts = complete(dlSegs);
    if (!parts) return false;
    const text = decodeDabText(Buffer.concat(parts.map((p) => p.chars)), parts[0].prefix[1] >> 4);
    if (text == null) return false;
    const tags = [];
    const plus = plusLink === dlToggle ? complete(plusSegs) : null;   // DL+ of this label only
    const cmd = plus && Buffer.concat(plus.map((p) => p.chars));
    if (cmd && cmd.length >= 4 && (cmd[0] >> 4) === 0) {     // DL Plus tags command
      const chars = Array.from(text);
      const nt = (cmd[0] & 0x03) + 1;
      const itemRunning = (cmd[0] & 0x04) !== 0;           // TS 102 980 §5.2.1: ITEM.* not shown while 0
      for (let i = 0; i < nt && 3 + i * 3 < cmd.length; i++) {
        const type = cmd[1 + i * 3] & 0x7F;
        if (!itemRunning && type >= 1 && type <= 11) continue;
        const start = cmd[2 + i * 3] & 0x7F;
        const len = (cmd[3 + i * 3] & 0x7F) + 1;
        if (type) tags.push({ type, text: chars.slice(start, start + len).join('') });
      }
    }
    const next = { text, tags };
    const changed = !label || label.text !== next.text || JSON.stringify(label.tags) !== JSON.stringify(next.tags);
    label = next;
    return changed;
  }

  // One complete DL data group (prefix + chars + CRC). Returns true when the label changed.
  function dataGroup(d) {
    const command = !!(d[0] & 0x10);
    let fieldLen = 0, isPlus = false;
    if (command) {
      const c = d[0] & 0x0F;
      if (c === 0x01) {                                      // remove label
        if (crcCcitt(d, 0, 2) !== ((d[2] << 8) | d[3])) return false;
        const changed = label?.text !== '';
        label = { text: '', tags: [] };
        dlSegs = new Map(); plusSegs = new Map();
        return changed;
      }
      if (c !== 0x02) return false;                          // only DL Plus is handled
      isPlus = true;
      fieldLen = (d[1] & 0x0F) + 1;
    } else fieldLen = (d[0] & 0x0F) + 1;
    if (crcCcitt(d, 0, 2 + fieldLen) !== ((d[2 + fieldLen] << 8) | d[3 + fieldLen])) return false;
    const s = { ...seg(d), chars: Buffer.from(d.subarray(2, 2 + fieldLen)) };
    if (isPlus) {
      if (plusLink !== null && plusLink !== s.link) plusSegs = new Map();
      plusLink = s.link;
      // the link bit of a DL Plus command = the toggle bit of its label: another value = a new label is coming
      if (dlToggle !== null && dlToggle !== s.link) { dlSegs = new Map(); dlToggle = null; }
      if (plusSegs.has(s.num)) return false;
      plusSegs.set(s.num, s);
      return complete(plusSegs) && complete(dlSegs) ? buildLabel() : false;
    }
    if (dlToggle !== null && dlToggle !== s.toggle) dlSegs = new Map();
    if (plusLink !== null && plusLink !== s.toggle) { plusSegs = new Map(); plusLink = null; }
    dlToggle = s.toggle;
    if (dlSegs.has(s.num)) return false;
    dlSegs.set(s.num, s);
    return buildLabel();
  }

  // Data subfield of a DL data group: start (CI type 2) or continuation (type 3)
  function dlSubfield(start, data) {
    if (start) dg = Buffer.alloc(0);
    else if (!dg.length) return false;
    dg = Buffer.concat([dg, data]);
    if (dg.length < 4) return false;
    const command = !!(dg[0] & 0x10);
    let need;
    if (command) need = (dg[0] & 0x0F) === 0x02 ? 2 + (dg[1] & 0x0F) + 1 + 2 : 4;
    else need = 2 + (dg[0] & 0x0F) + 1 + 2;
    if (dg.length < need) return false;
    const group = dg.subarray(0, need);
    dg = Buffer.alloc(0);
    return dataGroup(group);
  }

  // Data group length indicator (CI type 1): length of the next MOT data group
  let dgli = Buffer.alloc(0), dgliLen = 0;
  function dgliSubfield(start, data) {
    if (start) dgli = Buffer.alloc(0);
    else if (!dgli.length) return;
    dgli = Buffer.concat([dgli, data]);
    if (dgli.length < 4) return;
    const g = dgli.subarray(0, 4);
    dgli = Buffer.alloc(0);
    if (crcCcitt(g, 0, 2) === ((g[2] << 8) | g[3])) dgliLen = ((g[0] & 0x3F) << 8) | g[1];
  }
  // MOT data group carried in X-PAD (start / continuation), length given by the DGLI before it
  const mot = onSlide ? createMotAssembler((f) => {
    const jpeg = f.data[0] === 0xFF && f.data[1] === 0xD8, png = f.data[0] === 0x89 && f.data[1] === 0x50;
    if (f.contentType === 2 && (jpeg || png)) onSlide({ data: f.data, mime: png ? 'image/png' : 'image/jpeg', transportId: f.transportId });
  }) : null;
  let motParts = null, motLen = 0, motNeed = 0;
  function motSubfield(start, data) {
    if (start) { motNeed = dgliLen; dgliLen = 0; motParts = motNeed > 2 ? [] : null; motLen = 0; }
    if (!motParts) return;
    motParts.push(data);
    motLen += data.length;
    if (motLen < motNeed) return;
    const g = Buffer.concat(motParts).subarray(0, motNeed);
    motParts = null;
    mot.dataGroup(g);
  }

  // PAD of one AU. Returns true when a new / changed label is complete.
  function process(pad) {
    if (!pad || pad.fpad.length < 2) return false;
    const { xpad, fpad } = pad;
    const fpadType = fpad[0] >> 6;
    const xpadInd = (fpad[0] >> 4) & 0x03;
    const ciFlag = !!(fpad[1] & 0x02);
    const prev = lastCi;
    lastCi = null;
    if (fpadType !== 0 || (xpadInd !== 1 && xpadInd !== 2)) return false;
    const cis = [];
    let ciLen = 0;
    if (ciFlag) {
      if (xpadInd === 1) {                                   // short X-PAD: 1 CI + 3 bytes
        if (xpad.length < 1) return false;
        ciLen = 1;
        if ((xpad[0] & 0x1F) !== 0) cis.push({ type: xpad[0] & 0x1F, len: 3 });
      } else {                                               // variable size X-PAD: up to 4 CIs
        for (let i = 0; i < 4; i++) {
          if (xpad.length < i + 1) return false;
          ciLen++;
          if ((xpad[i] & 0x1F) === 0) break;                 // end marker
          cis.push({ type: xpad[i] & 0x1F, len: XPAD_LENS[xpad[i] >> 5] });
        }
      }
    } else if (prev) cis.push(prev);                         // continuation of the last subfield
    if (!cis.length) return false;
    let offset = ciLen;
    if (offset + cis.reduce((n, c) => n + c.len, 0) > xpad.length) return false;
    let changed = false, contType = -1;
    for (const ci of cis) {
      const data = xpad.subarray(offset, offset + ci.len);
      if (ci.type === 2 || ci.type === 3) {
        if (dlSubfield(ci.type === 2, data)) changed = true;
        contType = 3;
      } else if (mot && ci.type === 1) {
        dgliSubfield(ciFlag, data);
        contType = 1;
      } else if (mot && (ci.type === MOT_APPTY || ci.type === MOT_APPTY + 1)) {
        motSubfield(ci.type === MOT_APPTY, data);
        contType = MOT_APPTY + 1;
      } else contType = ci.type === 1 ? 1 : (ci.type % 2 === 0 ? ci.type + 1 : ci.type);   // start → its continuation type
      offset += ci.len;
    }
    lastCi = { type: contType, len: offset };
    return changed;
  }

  return { process, get label() { return label; } };
}

// ── Superframe alignment of one sub-channel ──
// push(frameBytes) per ETI frame; calls onAu(au) for each valid AU.
export function createSuperframeSync(onAu, onFormat = () => {}) {
  let frames = [];
  return (bytes) => {
    frames.push(Buffer.from(bytes));
    if (frames.length < 5) return false;
    const sf = Buffer.concat(frames);
    const aus = splitSuperframe(sf);
    if (!aus) { frames.shift(); return false; }               // not aligned yet (or a damaged frame)
    frames = [];
    onFormat(aus.length ? superframeFormat(sf) : null);        // input without data = frames of zeros: they pass the Fire code
    for (const au of aus) onAu(au);
    return true;
  };
}

// ── Monitor: one TCP connection for every direct service ──
// getTargets() → null (mux off, no direct service ON) or { port, services: [{ id, subchId }] }.
const RECONNECT_MS = 10000;
export function createPadMonitor({ getTargets, log = () => {}, connect = (port) => net.connect({ host: '127.0.0.1', port }) }) {
  let sock = null, port = 0, rest = null, lastTry = 0;
  let bySubch = new Map();              // subchId → { id, sync, pad }
  const results = new Map();            // service id → { dls, tags, artist, title, at, superframes, lastSf }
  let stats = { frames: 0, bytes: 0, resyncs: 0 };

  const close = () => {
    try { sock?.destroy(); } catch { /* ignore */ }
    sock = null; rest = null;
  };

  function entryFor(id) {
    if (!results.has(id)) results.set(id, { dls: null, tags: [], artist: null, title: null, at: 0, superframes: 0, lastSf: 0, slide: null, audio: null });
    return results.get(id);
  }

  function setTargets(list) {
    const next = new Map();
    for (const t of list) {
      const old = bySubch.get(t.subchId);
      if (old && old.id === t.id) { next.set(t.subchId, old); continue; }
      const r = entryFor(t.id);
      // last complete slide (JPEG / PNG bytes, ≤ 512 kB) kept in memory, served by getSlide()
      const pad = createPadDecoder({ onSlide: (sl) => {
        if (r.slide && r.slide.data.equals(sl.data)) return;   // repetition of the slide on air
        r.slide = { data: sl.data, mime: sl.mime, at: Date.now() };
      } });
      const onAu = (au) => {
        if (!pad.process(extractPad(au))) return;
        const l = pad.label;
        const tag = (n) => l.tags.find((x) => DLPLUS_TYPES[x.type] === n)?.text || null;
        Object.assign(r, { dls: l.text, tags: l.tags, artist: tag('artist'), title: tag('title'), at: Date.now() });
      };
      const sync = createSuperframeSync(onAu, (a) => { r.audio = a; });
      next.set(t.subchId, { id: t.id, sync: (b) => { if (sync(b)) { r.superframes++; r.lastSf = Date.now(); } } });
    }
    bySubch = next;
    const ids = new Set(list.map((t) => t.id));
    for (const id of results.keys()) if (!ids.has(id)) results.delete(id);
  }

  function frame(f) {
    const eti = parseEtiFrame(f);
    if (!eti) return false;
    stats.frames++;
    for (const [scid, s] of eti.streams) {
      const t = bySubch.get(scid);
      if (t) t.sync(f.subarray(s.offset, s.offset + s.length));
    }
    return true;
  }

  // Bytes of the TCP stream: whole 6144-byte frames, re-aligned on the ETI sync word if needed
  function data(chunk) {
    stats.bytes += chunk.length;
    let buf = rest ? Buffer.concat([rest, chunk]) : chunk;
    let pos = 0;
    while (buf.length - pos >= ETI_FRAME_LEN) {
      if (frame(buf.subarray(pos, pos + ETI_FRAME_LEN))) { pos += ETI_FRAME_LEN; continue; }
      stats.resyncs++;
      let next = -1;                                          // next byte position followed by an ETI sync word
      for (let i = pos + 1; i + 3 < buf.length; i++) {
        const w = (buf[i + 1] << 16) | (buf[i + 2] << 8) | buf[i + 3];
        if (w === 0x073AB6 || w === 0xF8C549) { next = i; break; }
      }
      if (next < 0) { pos = Math.max(pos, buf.length - 3); break; }
      pos = next;
    }
    rest = pos < buf.length ? Buffer.from(buf.subarray(pos)) : null;
  }

  // Called periodically (and cheaply): connects / disconnects / follows the service list
  function sync() {
    let targets = null;
    try { targets = getTargets(); } catch { targets = null; }
    if (!targets || !targets.services.length) {
      if (sock) log('direct inputs metadata: monitoring stopped', 'DEBUG');
      close(); bySubch = new Map(); results.clear();
      return;
    }
    setTargets(targets.services);
    if (sock && port !== targets.port) close();
    if (sock || Date.now() - lastTry < RECONNECT_MS) return;
    lastTry = Date.now();
    port = targets.port;
    const s = connect(port);
    sock = s;
    s.on('data', (c) => { try { data(c); } catch (e) { log(`direct inputs metadata: ${e.message}`, 'DEBUG'); } });
    s.on('error', (e) => { log(`direct inputs metadata: mux monitoring output (port ${port}): ${e.message}`, 'DEBUG'); });
    s.on('close', () => { if (sock === s) { sock = null; rest = null; } });
    log(`direct inputs metadata: reading the mux monitoring output (port ${port}) for ${targets.services.length} service(s)`, 'DEBUG');
  }

  function state() {
    const out = {};
    const now = Date.now();
    for (const [id, r] of results) {
      out[id] = { dls: r.dls, artist: r.artist, title: r.title, tags: r.tags, updatedAt: r.at || null,
        receiving: now - r.lastSf < 5000, audio: now - r.lastSf < 5000 ? r.audio : null,
        slide: r.slide ? { at: r.slide.at, mime: r.slide.mime, size: r.slide.data.length } : null };
    }
    return { connected: !!sock, services: out };
  }

  const getSlide = (id) => results.get(id)?.slide || null;

  return { sync, state, getSlide, stop: () => { close(); bySubch = new Map(); results.clear(); }, _data: data, _stats: () => stats };
}
