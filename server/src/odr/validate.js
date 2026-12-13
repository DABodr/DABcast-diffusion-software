import { parseAes67Uri } from './commandBuilder.js';
import { DAB_FREQ_TABLE } from '../defaults.js';

const PI_REGEX = /^(?:0x)?[0-9a-fA-F]{4}$/;

// Same rule as odr-dabmux (DabLabel::setFIG1ShortLabel): each character of the short label, spaces and
// upper / lower case included, found in the label in the same order. Spaces and case used to be ignored
// here: odr-dabmux then refused the .mux ("short label ... is not subset of label") and the whole
// multiplex stopped.
export function shortLabelMismatch(ps8, ps16) {
  const short = String(ps8 || '');
  const long = String(ps16 || '');
  if (!short || !long) return false;
  let pos = 0;
  for (const ch of short) {
    const idx = long.indexOf(ch, pos);
    if (idx === -1) return true;
    pos = idx + 1;
  }
  return false;
}

export function normalizePi(pi) {
  if (!pi) return null;
  const cleaned = String(pi).trim();
  if (!PI_REGEX.test(cleaned)) return null;
  const hex = cleaned.startsWith('0x') || cleaned.startsWith('0X')
    ? cleaned.slice(2)
    : cleaned;
  return `0x${hex.toUpperCase()}`;
}

export function validateService(service, allowedBitrates) {
  const errors = [];
  const warnings = [];
  const normalized = structuredClone(service);
  const piNormalized = normalizePi(service.identity?.pi);
  if (!piNormalized) {
    errors.push('Program identifier (PI) must be hexadecimal!');
  } else {
    normalized.identity.pi = piNormalized;
    normalized.identity.serviceIdHex = piNormalized;
  }

  const ps8 = String(service.identity?.ps8 || '');
  const ps16 = String(service.identity?.ps16 || '');
  if (ps8.length > 8) errors.push('PS8 must be at most 8 characters.');
  if (ps16.length > 16) errors.push('PS16 must be at most 16 characters.');
  if (ps8 && ps16 && shortLabelMismatch(ps8, ps16)) {
    errors.push('PS16 must contain all the characters of PS8, in the same order (spaces and upper / lower case included).');
  }

  if (!allowedBitrates.includes(Number(service.dab?.bitrateKbps))) {
    errors.push('Bitrate not allowed.');
  } else if ((service.dab?.eepMode || 'A') === 'B' && Number(service.dab.bitrateKbps) % 32 !== 0) {
    // ETSI EN 300 401 defines EEP-B only for n × 32 kbps (odr-dabmux does not check it: wrong sub-channel size)
    errors.push('EEP-B protection needs a bitrate multiple of 32 kbps.');
  }

  // HE-AAC v2 (PS) requires stereo
  const codec = String(service.audio?.codec || '');
  const channels = Number(service.audio?.channels);
  if (codec === 'HE-AAC v2 (PS)' && channels !== 2) {
    errors.push('HE-AAC v2 (PS) requires stereo (2 channels).');
  }
  // 8 kbps HE-AAC v1 in stereo: odr-audioenc writes superframes no receiver can decode (AU start
  // addresses past the 110 bytes of the superframe); HE-AAC v2 or mono are fine (issue #88).
  // Not for ZMQ / EDI direct inputs: the remote encoder chooses its codec.
  const directInput = ['ZMQ', 'EDI'].includes(String(service.input?.mode || '').toUpperCase());
  if (!directInput && Number(service.dab?.bitrateKbps) === 8 && (codec === '' || codec === 'HE-AAC v1 (SBR)') && channels !== 1) {
    errors.push('8 kbps with HE-AAC v1 in stereo cannot be decoded by receivers: choose HE-AAC v2, or mono.');
  }

  const port = Number(service.network?.ediOutputTcp?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push('Invalid input port (1-65535).');
  }

  // zmq-buffer 0 = odr-dabmux can hold no frame: every frame dropped (overrun), input always NoData (silent radio).
  // Absent = muxBuilder default (40), unchanged.
  const zbuf = service.input?.zmqBuffer;
  if (zbuf !== undefined && zbuf !== null && !(Number(zbuf) >= 1)) {
    errors.push('ZMQ buffer must be at least 1 frame (0 = odr-dabmux keeps no audio, the radio stays silent). Suggested: 80 / 40 for a web stream, 40 / 20 for a direct input.');
  }

  // Warning: VLC mode with HTTP/HTTPS streams (GStreamer recommended)
  const mode = String(service.input?.mode || '').toUpperCase();
  const uri = String(service.input?.uri || '');
  if (mode === 'VLC' && /^https?:\/\//i.test(uri)) {
    warnings.push('VLC input with an HTTP/HTTPS stream: GStreamer is recommended for stability.');
  }
  const backupMode = String(service.input?.backupMode || '').toUpperCase();
  if (backupMode && !['GSTREAMER', 'VLC'].includes(backupMode)) errors.push('Backup player must be GStreamer or VLC.');
  // AES67 (RTP multicast): input.uri = aes67://<multicast address>:<port>?format=&rate=&channels=[&iface=]
  if (mode === 'AES67') {
    if (!parseAes67Uri(uri)) {
      errors.push('AES67: invalid source, e.g. aes67://239.69.1.2:5004?format=L24&rate=48000&channels=2 (multicast address 224-239.x.x.x, L24 / L16, 44100 / 48000 / 96000 Hz, 1-2 channels).');
    } else if (service.input?.backupUri && !/^https?:\/\//i.test(String(service.input.backupUri))) {
      errors.push('AES67 source: the backup must be a web stream (http:// or https://).');
    }
  }
  // ALSA (local sound card): input.uri = ALSA capture device, passed to odr-audioenc -d
  if (mode === 'ALSA') {
    if (!/^[A-Za-z][A-Za-z0-9_]*(:[A-Za-z0-9_=,.-]+)?$/.test(uri)) {
      errors.push('Sound card: enter an ALSA capture device, e.g. plughw:1,0 or plughw:CARD=Device,DEV=0.');
    } else if (service.input?.backupUri && !/^https?:\/\//i.test(String(service.input.backupUri))) {
      errors.push('Sound card source: the backup must be a web stream (http:// or https://).');
    } else if (/^hw:/i.test(uri)) {
      warnings.push('hw: opens the card as it is: the encoder fails if the card does not support the sample rate. plughw: converts it.');
    }
  }

  // Service linking (optional, absent = nothing in the .mux): FIG 0/6 linkage set + FIG 0/21 frequencies,
  // FIG 0/24 for a DAB link. Normalised here (PI / SId / EId '0xABCD', FM in MHz with one decimal).
  const link = normalizeLinking(service.linking, errors);
  if (link) normalized.linking = link; else delete normalized.linking;

  return { errors, warnings, normalized };
}

// FM frequencies coded by FIG 0/21: 87.6–107.9 MHz in 0.1 MHz steps
const FM_MIN = 87.6, FM_MAX = 107.9;
export const LINK_MAX_ENTRIES = 8;
export function normalizeLinking(linking, errors = []) {
  if (linking === undefined || linking === null) return null;
  if (typeof linking !== 'object') { errors.push('Linking: invalid value.'); return null; }
  const fm = Array.isArray(linking.fm) ? linking.fm : [];
  const dab = Array.isArray(linking.dab) ? linking.dab : [];
  const enabled = linking.enabled === true;
  if (!enabled && !fm.length && !dab.length) return null;   // nothing declared = no linking (old presets)
  const out = { enabled, hard: linking.hard === true, lsn: null, fm: [], dab: [] };
  const lsn = typeof linking.lsn === 'string' ? parseInt(linking.lsn, /^0x/i.test(linking.lsn) ? 16 : 10) : Number(linking.lsn);
  if (Number.isInteger(lsn) && lsn >= 1 && lsn <= 0xFFF) out.lsn = lsn;
  else if (enabled || linking.lsn != null && linking.lsn !== '') errors.push('Linking: the linkage set number (LSN) must be 1-4095.');
  if (fm.length > LINK_MAX_ENTRIES || dab.length > LINK_MAX_ENTRIES) errors.push(`Linking: at most ${LINK_MAX_ENTRIES} FM and ${LINK_MAX_ENTRIES} DAB links.`);
  for (const [i, f] of fm.slice(0, LINK_MAX_ENTRIES).entries()) {
    const pi = normalizePi(f?.pi);
    if (!pi || pi === '0x0000') { errors.push(`Linking: FM link ${i + 1}: PI must be 4 hexadecimal digits (e.g. F201).`); continue; }
    // '98.5, 101.2' or '98.5 101.2'; French decimal comma accepted ('98,5 101,2'): a comma between two digits, the second alone, is a decimal point
    const txt = String(f.freqs ?? '');
    const raw = Array.isArray(f.freqs) ? f.freqs
      : txt.replace(/(\d),(\d)(?!\d)/g, '$1.$2').split(/[\s,;]+/).filter(Boolean);
    const freqs = [];
    for (const v of raw) {
      const mhz = Math.round(Number(String(v).replace(',', '.')) * 10) / 10;
      if (!(mhz >= FM_MIN && mhz <= FM_MAX)) { errors.push(`Linking: FM link ${pi.slice(2)}: ${v} is not an FM frequency (${FM_MIN}-${FM_MAX} MHz).`); continue; }
      if (!freqs.includes(mhz)) freqs.push(mhz);
    }
    if (freqs.length > LINK_MAX_ENTRIES) errors.push(`Linking: FM link ${pi.slice(2)}: at most ${LINK_MAX_ENTRIES} frequencies.`);
    if (out.fm.some((x) => x.pi === pi)) errors.push(`Linking: FM PI ${pi.slice(2)} given twice.`);
    out.fm.push({ pi, freqs: freqs.slice(0, LINK_MAX_ENTRIES) });
  }
  for (const [i, d] of dab.slice(0, LINK_MAX_ENTRIES).entries()) {
    const sid = normalizePi(d?.sid), eid = normalizePi(d?.eid);
    if (!sid || sid === '0x0000') { errors.push(`Linking: DAB link ${i + 1}: service ID (SId) must be 4 hexadecimal digits.`); continue; }
    if (!eid || eid === '0x0000') { errors.push(`Linking: DAB link ${i + 1}: ensemble ID (EId) must be 4 hexadecimal digits.`); continue; }
    const channel = String(d.channel || '').toUpperCase();
    if (channel && !DAB_FREQ_TABLE[channel]) errors.push(`Linking: DAB link ${sid.slice(2)}: unknown channel ${channel}.`);
    if (out.dab.some((x) => x.sid === sid && x.eid === eid)) errors.push(`Linking: DAB link ${sid.slice(2)} on ${eid.slice(2)} given twice.`);
    out.dab.push({ sid, eid, channel: DAB_FREQ_TABLE[channel] ? channel : '' });
  }
  if (enabled && !out.fm.length && !out.dab.length) errors.push('Linking: add at least one FM or DAB link, or turn linking off.');
  return out;
}
