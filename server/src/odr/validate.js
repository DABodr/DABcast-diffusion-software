import { parseAes67Uri } from './commandBuilder.js';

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

  return { errors, warnings, normalized };
}
