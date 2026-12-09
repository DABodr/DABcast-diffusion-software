// Sys. info: what odr-dabmux sends out of the computer, per output (read-only).
// Outputs and bit rates come from the .mux text (the running current.mux, or the one the current
// settings would give off air), so they always match what odr-dabmux really does.
// TCP outputs: measured with the kernel counters of each connection (ss bytes_acked, filtered on
// the mux's listening ports: cheap, no /proc scan). UDP outputs and off air: estimated.
// Loopback clients (web player, DLS monitor, local odr-dabmod) and clients of this PC connected through
// its own LAN address (peer = local address) are left out: they never leave the PC.
import { execFile } from 'node:child_process';

// Payload bytes per 24 ms frame, fitted on odr-dabmux 5 (tist on) and checked against its
// PFT code (lib/edioutput/PFT.cpp): exact to the byte for 1 and 3 sub-channels, FEC 0-3.
const FIC_BYTES = 96;                       // transmission mode I
const ediAfBytes = (bitrates) => 60 + FIC_BYTES + bitrates.reduce((t, b) => t + 3 * b + 8, 0);

function ediPacketBytes(bitrates, pft, fec) {
  const af = ediAfBytes(bitrates);
  if (!pft) return af;
  if (!(fec > 0)) {                           // fragmentation only, 1400 bytes max, 14-byte PF header
    const n = Math.ceil(af / 1400);
    return af + 14 * n;
  }
  const chunks = Math.ceil(af / 207);         // Reed-Solomon (255, 207): 48 parity bytes per chunk
  const rs = chunks * (Math.ceil(af / chunks) + 48);
  const maxPayload = Math.floor(chunks * 48 / (fec + 1));
  const n = Math.ceil(rs / maxPayload);
  return n * (Math.ceil(rs / n) + 16);        // 16-byte PF header with RSk / RSz
}

// kbit/s of payload for one destination (IP / TCP / UDP headers not counted)
export function estimateOutputKbps(kind, bitrates, { pft = false, fec = 0 } = {}) {
  const perFrame = (b) => b * 8 / 24;
  if (kind === 'eti') return 2048;                                         // raw ETI: fixed 6144-byte frames
  if (kind === 'zmq') return Math.round((bitrates.reduce((t, b) => t + b, 0) + 32 + 9.7 + 1.33 * bitrates.length) * 10) / 10;
  return Math.round(perFrame(ediPacketBytes(bitrates, pft, fec)) * 10) / 10;
}

// .mux text → sub-channel bit rates and network outputs
export function muxOutputsFromConfig(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim());
  const bitrates = [];
  const outputs = [];
  let section = '', depth = 0, ediDest = null, pft = false, fec = 0;
  for (const l of lines) {
    if (depth === 0) { const m = l.match(/^(\w+)\s*\{$/); if (m) { section = m[1]; depth = 1; } continue; }
    if (l.endsWith('{')) {
      depth++;
      if (section === 'outputs' && depth === 4) ediDest = { kind: 'edi', id: l.replace(/\s*\{$/, '') };
      else if (section === 'outputs' && depth === 2 && /^zeromq\b/.test(l)) ediDest = { kind: 'zmq', proto: 'tcp' };
      continue;
    }
    if (l === '}') {
      if (section === 'outputs' && ediDest && ((ediDest.kind === 'edi' && depth === 4) || (ediDest.kind === 'zmq' && depth === 2))) { outputs.push(ediDest); ediDest = null; }
      depth--; if (depth === 0) section = '';
      continue;
    }
    if (section === 'subchannels') { const m = l.match(/^bitrate\s+(\d+)/); if (m) bitrates.push(Number(m[1])); continue; }
    if (section !== 'outputs') continue;
    if (ediDest) {
      let m;
      if ((m = l.match(/^protocol\s+(\w+)/))) ediDest.proto = m[1];
      else if ((m = l.match(/^(?:listenport|port)\s+(\d+)/))) ediDest.port = Number(m[1]);
      else if ((m = l.match(/^destination\s+"([^"]*)"/))) ediDest.dest = m[1];
      else if ((m = l.match(/^endpoint\s+"tcp:\/\/[^:"]*:(\d+)"/))) ediDest.port = Number(m[1]);
      continue;
    }
    let m;
    if ((m = l.match(/^enable_pft\s+(\w+)/))) pft = m[1] === 'true';
    else if ((m = l.match(/^fec\s+(\d+)/))) fec = Number(m[1]);
    else if ((m = l.match(/^(\S+)\s+"zmq\+tcp:\/\/[^:"]*:(\d+)"/))) outputs.push({ kind: 'zmq', proto: 'tcp', id: m[1].replace(/^out_/, ''), port: Number(m[2]) });
    else if ((m = l.match(/^(\S+)\s+"tcp:\/\/[^:"]*:(\d+)"/))) outputs.push({ kind: 'eti', proto: 'tcp', id: m[1].replace(/^out_/, ''), port: Number(m[2]), monitor: m[1] === 'dablin' || m[1] === 'net' });
  }
  for (const o of outputs) if (o.kind === 'edi') { o.pft = pft; o.fec = fec; }
  return { bitrates, outputs };
}

const isLoopback = (addr) => /^(127\.|::1$|::ffff:127\.)/.test(addr);
const splitAddr = (s) => { const i = s.lastIndexOf(':'); return { addr: s.slice(0, i).replace(/^\[|\]$/g, '').replace(/%.*$/, ''), port: Number(s.slice(i + 1)) }; };

// `ss -Htin state established` text → [{ localPort, peer, bytes }]
export function parseSsConnections(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split('\n')) {
    if (!raw.trim()) continue;
    if (!/^\s/.test(raw)) {
      const f = raw.trim().split(/\s+/);
      if (f.length < 4) { cur = null; continue; }
      const local = splitAddr(f[2]), peer = splitAddr(f[3]);
      cur = { localPort: local.port, localAddr: local.addr, peer: peer.addr, peerPort: peer.port, bytes: null };
      out.push(cur);
    } else if (cur) {
      const m = raw.match(/bytes_acked:(\d+)/);
      if (m) cur.bytes = Number(m[1]);
    }
  }
  return out;
}

function runSs(ports) {
  const filter = `( ${ports.map((p) => `sport = :${p}`).join(' or ')} )`;
  return new Promise((resolve) => {
    execFile('ss', ['-Htin', 'state', 'established', filter], { timeout: 3000, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

// Rates need two readings: the previous counters per connection are kept here.
const _prev = new Map();
const RATE_WINDOW_MS = 4000;
let _cache = null;

// { running, measured, outputs: [{ kind, proto, id, port, dest, monitor, local, estimateKbps, clients: [{ peer, kbps }] }], totalKbps }
export async function muxNetOut({ muxText, running, now = Date.now(), ss = runSs }) {
  if (_cache && now - _cache.at < 1500 && _cache.text === muxText && _cache.running === running) return _cache.v;
  const { bitrates, outputs } = muxOutputsFromConfig(muxText);
  const tcpPorts = outputs.filter((o) => o.proto === 'tcp' && o.port).map((o) => o.port);
  let conns = null;
  if (running && tcpPorts.length) {
    const txt = await ss(tcpPorts);
    conns = txt == null ? null : parseSsConnections(txt);
  }
  const seen = new Set();
  let total = 0;
  const list = outputs.map((o) => {
    const estimateKbps = estimateOutputKbps(o.kind, bitrates, o);
    const r = { kind: o.kind, proto: o.proto || 'tcp', id: o.id || '', port: o.port || null, dest: o.dest || null, monitor: Boolean(o.monitor), estimateKbps, clients: [] };
    if (r.proto === 'udp') {
      r.local = Boolean(r.dest && isLoopback(r.dest));
      if (running && !r.local) total += estimateKbps;
      return r;
    }
    for (const c of (conns || []).filter((x) => x.localPort === o.port && !isLoopback(x.peer) && x.peer !== x.localAddr)) {
      const key = `${c.localPort}|${c.peer}|${c.peerPort}`;
      seen.add(key);
      // rate over at least RATE_WINDOW_MS: TCP acks come in bursts and Sys. info + other readers may ask
      // a few hundred ms apart (a short window gave 0 / 2x readings); in between, the last rate is kept
      const p = _prev.get(key);
      let kbps = p?.kbps ?? null;
      if (c.bytes != null && (!p || c.bytes < p.bytes)) _prev.set(key, { bytes: c.bytes, at: now, kbps: null });
      else if (c.bytes != null && now - p.at >= RATE_WINDOW_MS) {
        kbps = Math.round((c.bytes - p.bytes) * 8 / (now - p.at) * 10) / 10;
        _prev.set(key, { bytes: c.bytes, at: now, kbps });
      }
      r.clients.push({ peer: c.peer, kbps });
      total += kbps ?? estimateKbps;
    }
    return r;
  });
  for (const k of [..._prev.keys()]) if (!seen.has(k)) _prev.delete(k);
  const v = { running: Boolean(running), measured: conns != null, outputs: list, totalKbps: Math.round(total) };
  _cache = { at: now, text: muxText, running, v };
  return v;
}

export function _resetMuxNetOut() { _prev.clear(); _cache = null; }
