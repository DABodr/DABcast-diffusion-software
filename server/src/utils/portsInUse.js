// Which ports of a .mux are taken by another program, for the message shown when odr-dabmux cannot start
// ('Address already in use' does not say which one). Read-only: /proc/net, called once odr-dabmux is dead.
import fs from 'node:fs';

// Ports odr-dabmux listens on: inputs, outputs, management / telnet / remote control
export function muxListenPorts(muxText) {
  const tcp = new Set(), udp = new Set();
  for (const raw of String(muxText || '').split('\n')) {
    const l = raw.trim();
    if (/^zmq-/.test(l)) continue;                                   // buffer sizes
    let m = /^inputuri\s+"udp:\/\/[^"]*:(\d+)"/.exec(l);
    if (m) { udp.add(Number(m[1])); continue; }
    m = /tcp:\/\/[^\s"]*:(\d+)/.exec(l) || /^(?:managementport|telnetport|listenport)\s+(\d+)/.exec(l);
    if (m && Number(m[1]) > 0) tcp.add(Number(m[1]));
  }
  return { tcp: [...tcp], udp: [...udp] };
}

// Local ports of a /proc/net/{tcp,udp}[6] table (TCP: listening sockets only, state 0A)
export function boundPorts(table, { listening }) {
  const out = new Set();
  for (const l of String(table || '').split('\n').slice(1)) {
    const f = l.trim().split(/\s+/);
    if (f.length > 3 && (!listening || f[3] === '0A')) out.add(parseInt(f[1].split(':').pop(), 16));
  }
  return out;
}

export function takenMuxPorts(muxText, read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }) {
  const want = muxListenPorts(muxText);
  const used = (proto, listening) => new Set([proto, `${proto}6`].flatMap((p) => [...boundPorts(read(`/proc/net/${p}`), { listening })]));
  const tcp = used('tcp', true), udp = used('udp', false);
  return [...want.tcp.filter((p) => tcp.has(p)), ...want.udp.filter((p) => udp.has(p))];
}
