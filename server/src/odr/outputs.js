// Transmitter outputs of odr-dabmux for the "NETWORK" transmission mode (settings.dabmux.outputs).
// One list, any number of outputs, each feeding one transmitter / modulator / converter:
//   zmq      ETI over ZeroMQ, dabmux listens (EasyDAB, ODR-DabMod, digris-zmq-converter)
//   eti-tcp  raw ETI over TCP, dabmux listens
//   edi-tcp  EDI over TCP, dabmux listens (transmitters / digris-edi-tcp-converter connect to it)
//   edi-udp  EDI over UDP, dabmux sends to the transmitter (unicast or multicast)
//   edi-srt  EDI over SRT, listener: dabmux sends EDI/UDP to 127.0.0.1:localPort, srt-live-transmit (started
//            by appState) listens on port (UDP) and the transmitter connects to it (caller). PFT is forced:
//            an SRT live packet carries at most 1456 bytes, an EDI frame without PFT is ~3 kB (truncated).
//   hackrf   local SDR: an internal EDI/TCP output (port) read by odr-dabmod on this machine, which
//            feeds hackrf_transfer — the chain of the HACKRF mode, same settings (started by appState).
//            Kept for the settings saved before the sdr output; the UI shows it as an sdr HackRF.
//   sdr      local SDR through SoapySDR (HackRF, LimeSDR, BladeRF, PlutoSDR, any SoapySDR device): odr-dabmod
//            on this machine reads its internal EDI/TCP output and drives the device (one local modulator)
// PFT / FEC is ONE setting for all EDI outputs (ediOptions): odr-dabmux 5.1.0 reads enable_pft / fec
// only at the level of the edi block (DabMux.cpp), a per-destination value would be ignored.
// Only one ZMQ output can carry metadata: its block name "zeromq" must be unique in the config.
// The legacy modes (EASYDAB / EDI / HACKRF / USRP1) do not use this list and are unchanged.
// Pure functions: no I/O, used by muxBuilder (config text), the settings route and the UI.

import { DAB_FREQ_TABLE } from '../defaults.js';
import { shortLabelMismatch } from './validate.js';

export const OUTPUT_TYPES = ['zmq', 'eti-tcp', 'edi-tcp', 'edi-udp', 'edi-srt', 'hackrf', 'sdr'];

// SoapySDR devices of the 'sdr' output: driver name and starting values (set by the UI when the device
// is chosen, editable). Tested on real hardware: HackRF only. txGain = SoapySDR overall TX gain in dB.
// masterClockRate 0 = not set (driver default); bandwidth 0 = automatic (odr-dabmod).
// HackRF: 61 = VGA 47 + the 14 dB amplifier (= hackrf_transfer -x 47 -a 1); no settable master clock (the
// LimeSDR value of the ODR example fails); 1.75 MHz bandwidth as hackrf_transfer -b.
// SDR output digital gain (odr-dabmod [modulator] digital_gain): above 1 the samples are clipped — more power
// (about +6 dB at 2, +11 dB at 4 in Var mode) but a distorted signal with spill on the adjacent channels
export const SDR_MAX_DIGITAL_GAIN = 4;

export const SDR_DEVICES = {
  // maxTxGain: the HackRF refuses a higher value and then transmits at gain 0 (seen: 70 → "Actual TX gain: 0")
  hackrf: { label: 'HackRF', driver: 'hackrf', txGain: 61, maxTxGain: 61, masterClockRate: 0, bandwidth: 1750000 },
  lime: { label: 'LimeSDR', driver: 'lime', txGain: 40, masterClockRate: 32768000, bandwidth: 0 },   // ODR example values
  bladerf: { label: 'BladeRF', driver: 'bladerf', txGain: 20, masterClockRate: 0, bandwidth: 0 },
  plutosdr: { label: 'PlutoSDR', driver: 'plutosdr', txGain: 40, masterClockRate: 0, bandwidth: 0 },
  custom: { label: 'Other (SoapySDR args)', driver: '', txGain: 20, masterClockRate: 0, bandwidth: 0 },
};
// device string given to SoapySDR (device= of dabmod.ini): driver + optional extra args (serial=…)
export const sdrDeviceString = (o) => {
  const d = SDR_DEVICES[o.device];
  if (!d || !d.driver) return o.deviceArgs;
  return o.deviceArgs ? `driver=${d.driver},${o.deviceArgs}` : `driver=${d.driver}`;
};
// characters allowed in the SoapySDR args / antenna written to dabmod.ini (no line break, no ';' comment)
const isIniSafe = (s) => /^[A-Za-z0-9_=,.:\/ -]*$/.test(s);

// alerts: a transmitter leaving the output is reported as an alert (ERROR / WARN); false = INFO log line
// only (a receiver that disconnects on purpose, e.g. a monitor scanning the band). Absent = true.
const DEFAULTS = {
  zmq: { ip: '0.0.0.0', port: 18081, allowMetadata: false, alerts: true },
  'eti-tcp': { ip: '0.0.0.0', port: 9902, alerts: true },
  'edi-tcp': { port: 13000, alerts: true },
  'edi-udp': { destination: '', port: 12000, sourcePort: 13000, source: '', ttl: 1 },
  // port = SRT listen port (UDP, opened on the router); latency in ms (the larger of both ends applies);
  // passphrase '' = no encryption; localPort = internal UDP port dabmux → srt-live-transmit (127.0.0.1)
  'edi-srt': { port: 9000, latency: 1000, passphrase: '', localPort: 12100, alerts: true },
  hackrf: { port: 13090, dabBlock: '7A', txGain: 47, maxFramesQueued: 580, gainmode: 2, digitalGain: 1, rate: 4096000 },
  // defaults = the HackRF of SDR_DEVICES
  sdr: { port: 13090, device: 'hackrf', deviceArgs: '', dabBlock: '7A', txGain: 61, masterClockRate: 0, txAntenna: '', bandwidth: 1750000, maxFramesQueued: 580, gainmode: 2, digitalGain: 1, rate: 2048000 },
};

const isPort = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;
const isIpv4 = (s) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s) && s.split('.').every((n) => Number(n) <= 255);
export const isSrtPassphrase = (s) => /^[A-Za-z0-9._~!*+=:\/@-]{10,79}$/.test(String(s));
const isMulticast = (s) => isIpv4(s) && Number(s.split('.')[0]) >= 224 && Number(s.split('.')[0]) <= 239;

// One output with its defaults, unknown fields dropped, numbers coerced. Never throws.
export function normalizeOutput(o, index = 0) {
  // an unknown type is KEPT as it is (with its fields) and refused by validateOutputs: never turned
  // silently into another type (an older DABcast once saved a HackRF output as an EDI/TCP one)
  if (!OUTPUT_TYPES.includes(o?.type)) {
    return { ...o, id: String(o?.id || `out${index + 1}`), name: String(o?.name ?? '').trim() || `Output ${index + 1}`, enabled: o?.enabled !== false, type: String(o?.type ?? ''), unknown: true };
  }
  const type = o.type;
  const d = DEFAULTS[type];
  const out = {
    id: String(o?.id || `out${index + 1}`).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || `out${index + 1}`,
    name: String(o?.name ?? '').trim().slice(0, 40) || `Output ${index + 1}`,
    enabled: o?.enabled !== false,
    type,
  };
  for (const [k, v] of Object.entries(d)) {
    const given = o?.[k];
    if (typeof v === 'number') out[k] = given === undefined || given === '' ? v : Number(given);
    else if (typeof v === 'boolean') out[k] = given === undefined ? v : given === true || given === 'true';
    else out[k] = given === undefined || given === null ? v : String(given).trim();
  }
  return out;
}

export function normalizeOutputs(list) {
  return (Array.isArray(list) ? list : []).map(normalizeOutput);
}

// Pre-filled list for the NETWORK mode from the current (legacy) settings: what the user had.
export function outputsFromLegacy(dabmux = {}) {
  const mode = String(dabmux.txMode || 'EASYDAB').toUpperCase();
  if (mode === 'EDI') {
    return normalizeOutputs([{
      id: 'edi', name: 'EDI', type: 'edi-tcp', port: Number(dabmux.ediTcpListenPort) || 13000,
    }]);
  }
  if (mode === 'EASYDAB') {
    return normalizeOutputs([{
      id: 'easydab', name: 'EasyDAB V2', type: 'zmq',
      ip: dabmux.easyDabOutput?.ip || '0.0.0.0', port: Number(dabmux.easyDabOutput?.port) || 18081,
    }]);
  }
  if (mode === 'HACKRF') {   // same chain: odr-dabmod on the same internal EDI port, same settings
    const hk = dabmux.hackrf || {};
    return normalizeOutputs([{ id: 'hackrf', name: 'HackRF', type: 'hackrf', port: Number(dabmux.ediTcpListenPort) || 13000,
      dabBlock: hk.dabBlock || '7A', txGain: hk.txGain ?? 47, maxFramesQueued: hk.maxFramesQueued ?? 580, gainmode: hk.gainmode ?? 2,
      digitalGain: hk.digitalGain ?? 1, rate: hk.rate || 4096000 }]);
  }
  return [];   // USRP1 (no longer offered): no output
}

// Errors (array of strings, empty = valid). reserved: Map port -> what uses it (service inputs,
// management ports, web UI, ETI monitor) — a listening output must not take one of them.
export const normalizeEdiOptions = (e) => ({ pft: e?.pft === true || e?.pft === 'true', fec: e?.fec === undefined || e?.fec === '' ? 2 : Number(e.fec) });

export function validateOutputs(list, { reserved = new Map(), ediOptions = normalizeEdiOptions() } = {}) {
  const errors = [];
  const listening = new Map();   // port -> output name (outputs where dabmux listens)
  const ids = new Set();
  for (const o of list) {
    const label = `"${o.name}"`;
    if (o.unknown) { errors.push(`${label}: unknown output type "${o.type}" (made by a newer DABcast?) — update DABcast or remove this output`); continue; }
    if (ids.has(o.id)) errors.push(`${label}: duplicate id ${o.id}`);
    ids.add(o.id);
    if (!isPort(o.port)) { errors.push(`${label}: port must be 1-65535`); continue; }
    if (o.type === 'edi-udp') {
      if (!isIpv4(o.destination)) errors.push(`${label}: destination must be an IPv4 address (transmitter or multicast group)`);
      if (!isPort(o.sourcePort)) errors.push(`${label}: source port must be 1-65535`);
      if (o.source && !isIpv4(o.source)) errors.push(`${label}: source interface must be an IPv4 address of this machine`);
      if (isMulticast(o.destination) && !(Number.isInteger(o.ttl) && o.ttl >= 1 && o.ttl <= 255)) errors.push(`${label}: multicast TTL must be 1-255`);
      continue;   // dabmux sends: the port is on the transmitter, not on this machine
    }
    if (o.type === 'edi-srt') {
      if (!isPort(o.localPort)) errors.push(`${label}: internal port must be 1-65535`);
      else if (o.localPort === o.port) errors.push(`${label}: the internal port must differ from the SRT port`);
      if (!(Number.isInteger(o.latency) && o.latency >= 20 && o.latency <= 8000)) errors.push(`${label}: SRT latency must be 20-8000 ms`);
      // goes into the srt:// address (query string): no & ? # % or space
      if (o.passphrase && !isSrtPassphrase(o.passphrase)) errors.push(`${label}: passphrase must be 10-79 characters: letters, digits and . _ - ~ ! * + = : / @ only`);
      if (o.enabled && isPort(o.localPort)) {
        if (listening.has(o.localPort)) errors.push(`${label}: internal port ${o.localPort} already used by "${listening.get(o.localPort)}"`);
        else if (reserved.has(o.localPort)) errors.push(`${label}: internal port ${o.localPort} is used by ${reserved.get(o.localPort)}`);
        listening.set(o.localPort, o.name);
      }
    }
    if (o.type === 'hackrf') {
      if (!DAB_FREQ_TABLE[o.dabBlock]) errors.push(`${label}: unknown DAB block ${o.dabBlock}`);
      if (!(Number.isFinite(o.txGain) && o.txGain >= 0 && o.txGain <= 47)) errors.push(`${label}: TX gain must be 0-47`);
      if (!(Number.isInteger(o.maxFramesQueued) && o.maxFramesQueued >= 1 && o.maxFramesQueued <= 2000)) errors.push(`${label}: max frames queued must be 1-2000`);
    }
    if (o.type === 'sdr') {
      if (!SDR_DEVICES[o.device]) errors.push(`${label}: unknown SDR device ${o.device}`);
      if (o.device === 'custom' && !o.deviceArgs) errors.push(`${label}: enter the SoapySDR device args (e.g. driver=lime,serial=…)`);
      if (!isIniSafe(o.deviceArgs) || !isIniSafe(o.txAntenna)) errors.push(`${label}: device args / antenna: letters, digits and = , . : / _ - only`);
      if (!DAB_FREQ_TABLE[o.dabBlock]) errors.push(`${label}: unknown DAB block ${o.dabBlock}`);
      const gmax = SDR_DEVICES[o.device]?.maxTxGain;
      if (gmax !== undefined) {
        if (!(Number.isFinite(o.txGain) && o.txGain >= 0 && o.txGain <= gmax)) errors.push(`${label}: TX gain must be 0-${gmax} dB for this device`);
      } else if (!(Number.isFinite(o.txGain) && o.txGain >= -50 && o.txGain <= 100)) errors.push(`${label}: TX gain must be -50 to 100 dB`);
      // above 1 the samples are clipped (distorted signal, spill on the adjacent channels): allowed up to SDR_MAX_DIGITAL_GAIN
      if (!(Number.isFinite(o.digitalGain) && o.digitalGain > 0 && o.digitalGain <= SDR_MAX_DIGITAL_GAIN)) errors.push(`${label}: digital gain must be above 0 and at most ${SDR_MAX_DIGITAL_GAIN}`);
      if (!(Number.isInteger(o.masterClockRate) && o.masterClockRate >= 0)) errors.push(`${label}: master clock rate must be 0 (not set) or a rate in Hz`);
      if (!(Number.isInteger(o.bandwidth) && o.bandwidth >= 0)) errors.push(`${label}: bandwidth must be 0 (automatic) or a value in Hz`);
      if (!(Number.isInteger(o.maxFramesQueued) && o.maxFramesQueued >= 1 && o.maxFramesQueued <= 2000)) errors.push(`${label}: max frames queued must be 1-2000`);
    }
    if (o.type === 'zmq' || o.type === 'eti-tcp') {
      if (!isIpv4(o.ip)) errors.push(`${label}: listen address must be an IPv4 address (0.0.0.0 = all interfaces)`);
    }
    if (o.enabled) {
      if (listening.has(o.port)) errors.push(`${label}: port ${o.port} already used by "${listening.get(o.port)}"`);
      else if (reserved.has(o.port)) errors.push(`${label}: port ${o.port} is used by ${reserved.get(o.port)}`);
      listening.set(o.port, o.name);
    }
  }
  if (!list.some((o) => o.enabled)) errors.push('At least one output must be ON');
  if (list.filter((o) => o.enabled && o.type === 'hackrf').length > 1) errors.push('Only one HackRF output can be ON (one local device)');
  else if (list.filter((o) => o.enabled && (o.type === 'hackrf' || o.type === 'sdr')).length > 1) errors.push('Only one local SDR output (HackRF or SDR) can be ON: one odr-dabmod on this server');
  if (list.filter((o) => o.enabled && o.type === 'zmq' && o.allowMetadata).length > 1) {
    errors.push('Only one ZMQ output can send timestamps (metadata): untick it on the others');
  }
  if (!(Number.isInteger(ediOptions.fec) && ediOptions.fec >= 0 && ediOptions.fec <= 5)) errors.push('EDI FEC must be 0-5');
  return errors;
}

// Imported file (Import config): gains of a local SDR / HackRF out of range are brought back to the limit
// instead of refusing the whole file (an export made before 1.10.7 can hold a HackRF TX gain of 63 or a
// digital gain of 2). Same limits as validateOutputs and the Settings screen; the modulator start already
// does the same for the sdr output. dabmux.outputs must be normalized. Changes dabmux in place and
// returns what was changed (logged by the import route).
export function clampImportedGains(dabmux) {
  const notes = [];
  const clamp = (o, k, lo, hi, what, name) => {
    const v = o?.[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return;   // not a number: refused by the checks
    const c = Math.min(hi, Math.max(lo, v));
    if (c !== v) { notes.push(`"${name}": ${what} ${v} brought back to ${c}`); o[k] = c; }
  };
  for (const o of Array.isArray(dabmux?.outputs) ? dabmux.outputs : []) {
    if (o.type === 'hackrf') clamp(o, 'txGain', 0, 47, 'TX gain', o.name);
    if (o.type === 'sdr') {
      const gmax = SDR_DEVICES[o.device]?.maxTxGain;
      clamp(o, 'txGain', gmax !== undefined ? 0 : -50, gmax ?? 100, 'TX gain', o.name);
      if (o.digitalGain > SDR_MAX_DIGITAL_GAIN) clamp(o, 'digitalGain', 0, SDR_MAX_DIGITAL_GAIN, 'digital gain', o.name);
    }
    if (o.type === 'hackrf' || o.type === 'sdr') clamp(o, 'maxFramesQueued', 1, 2000, 'max frames queued', o.name);
  }
  if (dabmux?.hackrf && typeof dabmux.hackrf === 'object') {   // HACKRF mode (hackrf_transfer -x 0-47)
    clamp(dabmux.hackrf, 'txGain', 0, 47, 'TX gain', 'HackRF (HACKRF mode)');
    clamp(dabmux.hackrf, 'digitalGain', 0, 10, 'digital gain', 'HackRF (HACKRF mode)');
  }
  return notes;
}

// Multiplex settings written as they are into the .mux, dabmod.ini and the hackrf_transfer arguments,
// from the Settings screen (PATCH /api/settings) or an imported file. Only the fields given are checked
// (a patch, a file); every value the Settings screen sends is accepted (an empty port field = 0).
// Nothing may add a line to the .mux. Errors (array of strings, empty = valid).
// currentEnsemble: the saved ensemble, only used to check a label / short label pair when one of the two
// is not in this patch
export function validateBaseSettings({ ensemble, dabmux, currentEnsemble } = {}) {
  const errors = [];
  const given = (o, k) => o && typeof o === 'object' && o[k] !== undefined && o[k] !== null;
  const isPortOr0 = (v) => /^\d{1,5}$/.test(String(v)) && Number(v) <= 65535;
  const isNum = (v, lo, hi) => (typeof v === 'number' || /^-?\d+(\.\d+)?$/.test(String(v))) && Number(v) >= lo && Number(v) <= hi;
  if (ensemble !== undefined) {
    if (given(ensemble, 'idHex') && !/^0x[0-9A-F]{4}$/i.test(String(ensemble.idHex))) errors.push('Ensemble ID must be 0x + 4 hexadecimal characters (ex: 0xF401)');
    if (given(ensemble, 'eccHex') && !/^0x[0-9A-F]{2}$/i.test(String(ensemble.eccHex))) errors.push('ECC must be 0x + 2 hexadecimal characters (ex: 0xE1)');
    if (given(ensemble, 'internationalTable') && !/^\d{1,3}$/.test(String(ensemble.internationalTable))) errors.push('International table must be a number (1 = default)');
    if (given(ensemble, 'localTimeOffset') && ensemble.localTimeOffset !== 'auto' && !isNum(ensemble.localTimeOffset, -24, 24)) errors.push('Local time offset must be "auto" or a number of hours (-24 to 24)');
    // labels: same rule as odr-dabmux, which refuses the .mux (the whole multiplex stops) otherwise
    if (given(ensemble, 'label') || given(ensemble, 'shortlabel')) {
      const label = String(given(ensemble, 'label') ? ensemble.label : (currentEnsemble?.label ?? ''));
      const short = String(given(ensemble, 'shortlabel') ? ensemble.shortlabel : (currentEnsemble?.shortlabel ?? ''));
      if (label.length > 16) errors.push('Ensemble label must be at most 16 characters');
      if (short.length > 8) errors.push('Ensemble short label must be at most 8 characters');
      if (shortLabelMismatch(short, label)) errors.push('Ensemble label must contain all the characters of the short label, in the same order (spaces and upper / lower case included)');
    }
  }
  if (dabmux !== undefined) {
    for (const k of ['telnetPort', 'managementPort', 'ediTcpListenPort', 'zmqPort']) {
      if (given(dabmux, k) && !isPortOr0(dabmux[k])) errors.push(`${k} must be a port number 1-65535`);
    }
    if (given(dabmux, 'zmqEndpoint') && dabmux.zmqEndpoint !== '' && !/^(tcp:\/\/[A-Za-z0-9.*_-]+:\d{1,5}|ipc:\/\/[A-Za-z0-9._\/-]+)$/.test(String(dabmux.zmqEndpoint))) {
      errors.push('zmqEndpoint must look like tcp://lo:12722');
    } else if (/^tcp:/.test(String(dabmux.zmqEndpoint || '')) && Number(/:(\d+)$/.exec(dabmux.zmqEndpoint)[1]) > 65535) {
      errors.push('zmqEndpoint: port must be 1-65535');
    }
    if (given(dabmux, 'txMode') && !['EASYDAB', 'EDI', 'HACKRF', 'USRP1', 'NETWORK'].includes(String(dabmux.txMode).toUpperCase())) errors.push(`Unknown transmission mode "${String(dabmux.txMode).slice(0, 20)}"`);
    const ed = dabmux.easyDabOutput;
    if (given(dabmux, 'easyDabOutput')) {
      if (given(ed, 'ip') && !/^[A-Za-z0-9.:_-]*$/.test(String(ed.ip))) errors.push('EasyDAB output: listen address must be an IP address (0.0.0.0 = all interfaces)');
      for (const k of ['port', 'netPort']) if (given(ed, k) && !isPortOr0(ed[k])) errors.push(`EasyDAB output: ${k} must be a port number 1-65535`);
    }
    const hk = dabmux.hackrf;
    if (given(dabmux, 'hackrf')) {
      const p = 'HackRF (HACKRF mode)';
      if (given(hk, 'dabBlock') && !DAB_FREQ_TABLE[hk.dabBlock]) errors.push(`${p}: unknown DAB block ${String(hk.dabBlock).slice(0, 8)}`);
      if (given(hk, 'txGain') && !isNum(hk.txGain, 0, 47)) errors.push(`${p}: TX gain must be 0-47`);
      if (given(hk, 'digitalGain') && !isNum(hk.digitalGain, 0, 10)) errors.push(`${p}: digital gain must be 0-10`);
      if (given(hk, 'maxFramesQueued') && !(/^\d+$/.test(String(hk.maxFramesQueued)) && isNum(hk.maxFramesQueued, 1, 2000))) errors.push(`${p}: max frames queued must be 1-2000`);
      if (given(hk, 'gainmode') && !['0', '1', '2'].includes(String(hk.gainmode))) errors.push(`${p}: gain mode must be 0, 1 or 2`);
      // odr-dabmod: a multiple of the DAB rate 2.048 MS/s (the Settings screen offers 2048000 / 4096000)
      if (given(hk, 'rate') && !(/^\d+$/.test(String(hk.rate)) && Number(hk.rate) > 0 && Number(hk.rate) <= 20480000 && Number(hk.rate) % 2048000 === 0)) errors.push(`${p}: sample rate must be 2048000 or 4096000`);
    }
  }
  return errors;
}

// Lines of the .mux "outputs { }" block for the NETWORK mode. The raw ETI monitoring output
// (Player / Dablin, easyDabOutput.netPort) is always added, as in the legacy modes, and
// "throttle simul://" is the single output that paces dabmux in real time (none of the network
// outputs applies back-pressure).
export function buildOutputLines(list, { monitorIp = '0.0.0.0', monitorPort = 9901, ediOptions = {} } = {}) {
  const edio = normalizeEdiOptions(ediOptions);
  const on = normalizeOutputs(list).filter((o) => o.enabled && !o.unknown);
  const lines = ['    throttle "simul://"'];
  // one-line outputs: "out_" prefix so that an id never collides with edi / zeromq / throttle / dablin
  for (const o of on.filter((x) => x.type === 'zmq')) {
    if (o.allowMetadata) {
      // new ZMQ format: metadata (EDI time, UTC offset) read by the EasyDAB — needs leap-second info, like EDI
      lines.push('    zeromq {');
      lines.push(`        endpoint "tcp://${o.ip === '0.0.0.0' ? '*' : o.ip}:${o.port}"`);
      lines.push('        allowmetadata true');
      lines.push('    }');
    } else {
      lines.push(`    out_${o.id} "zmq+tcp://${o.ip}:${o.port}"`);   // legacy format = allowmetadata false
    }
  }
  for (const o of on.filter((x) => x.type === 'eti-tcp')) {
    lines.push(`    out_${o.id} "tcp://${o.ip}:${o.port}"`);
  }
  const edi = on.filter((x) => x.type === 'edi-tcp' || x.type === 'edi-udp' || x.type === 'edi-srt' || x.type === 'hackrf' || x.type === 'sdr');
  if (edi.length) {
    lines.push('    edi {');
    lines.push('        destinations {');
    for (const o of edi) {
      lines.push(`            ${o.id} {`);
      if (o.type === 'edi-tcp' || o.type === 'hackrf' || o.type === 'sdr') {   // hackrf / sdr: local odr-dabmod connects here
        lines.push('                protocol tcp');
        lines.push(`                listenport ${o.port}`);
      } else if (o.type === 'edi-srt') {   // to the local SRT relay (srt-live-transmit, started by appState)
        lines.push('                protocol udp');
        lines.push('                destination "127.0.0.1"');
        lines.push(`                port ${o.localPort}`);
        lines.push('                sourceport 0');   // required by odr-dabmux 5.1.0; 0 = any free port
      } else {
        lines.push('                protocol udp');
        lines.push(`                destination "${o.destination}"`);
        lines.push(`                port ${o.port}`);
        lines.push(`                sourceport ${o.sourcePort}`);
        if (o.source) lines.push(`                source "${o.source}"`);
        if (isMulticast(o.destination)) lines.push(`                ttl ${o.ttl}`);
      }
      lines.push('            }');
    }
    lines.push('        }');
    // common to every EDI output (see above); PFT is usual for UDP, useless (but harmless) on TCP.
    // Only with a real EDI output: the PFT field is not shown for a HackRF alone, and the HACKRF mode
    // feeds odr-dabmod without PFT — same here.
    // EDI over SRT: PFT always (fragments fit an SRT packet); turned on by it alone → without FEC (SRT
    // retransmits), else the FEC chosen for the other EDI outputs
    const srt = edi.some((x) => x.type === 'edi-srt');
    const pft = (edio.pft && edi.some((x) => x.type !== 'hackrf' && x.type !== 'sdr')) || srt;
    lines.push(`        enable_pft ${pft ? 'true' : 'false'}`);
    if (pft) lines.push(`        fec ${edio.pft ? edio.fec : 0}`);
    lines.push('    }');
  }
  lines.push(`    dablin "tcp://${monitorIp}:${monitorPort}"`);
  return lines;
}


// Enabled EDI over SRT outputs of a NETWORK outputs list (one srt-live-transmit relay each, appState)
export const srtOutputs = (list) => normalizeOutputs(list).filter((o) => o.enabled && o.type === 'edi-srt');

// The enabled local SDR output (HackRF or SoapySDR 'sdr') of a NETWORK outputs list (normalized), or null
export const localHackrfOutput = (list) => normalizeOutputs(list).find((o) => o.enabled && (o.type === 'hackrf' || o.type === 'sdr')) || null;
