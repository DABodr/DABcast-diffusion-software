import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateOutputKbps, muxOutputsFromConfig, parseSsConnections, muxNetOut, _resetMuxNetOut } from '../src/muxNetOut.js';
import { buildOutputLines } from '../src/odr/outputs.js';

// Measured on odr-dabmux (3 sub-channels 96 + 64 + 48, 1 sub-channel 96), payload in kbit/s
test('EDI estimate matches odr-dabmux measurements (no PFT, PFT FEC 0-3)', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) <= 0.5, `${a} vs ${b}`);
  near(estimateOutputKbps('edi', [96]), 150.8);
  near(estimateOutputKbps('edi', [96, 64, 48]), 268.2);
  near(estimateOutputKbps('edi', [96], { pft: true, fec: 0 }), 155.5);
  near(estimateOutputKbps('edi', [96, 64, 48], { pft: true, fec: 0 }), 272.8);
  near(estimateOutputKbps('edi', [96], { pft: true, fec: 1 }), 248.9);
  near(estimateOutputKbps('edi', [96, 64, 48], { pft: true, fec: 1 }), 392.3);
  near(estimateOutputKbps('edi', [96], { pft: true, fec: 2 }), 268.7);
  near(estimateOutputKbps('edi', [96, 64, 48], { pft: true, fec: 2 }), 421.3);
  near(estimateOutputKbps('edi', [96], { pft: true, fec: 3 }), 294.7);
  near(estimateOutputKbps('edi', [96, 64, 48], { pft: true, fec: 3 }), 448.1);
  assert.equal(estimateOutputKbps('eti', [96]), 2048);
  assert.ok(Math.abs(estimateOutputKbps('zmq', [96, 64, 48]) - 253.7) < 1);
});

test('outputs read from the .mux text the app generates', () => {
  const lines = buildOutputLines([
    { id: 'ez', name: 'EasyDAB', type: 'zmq', ip: '0.0.0.0', port: 18081, allowMetadata: true },
    { id: 'old', name: 'Old', type: 'zmq', ip: '0.0.0.0', port: 18082 },
    { id: 'eti1', name: 'ETI', type: 'eti-tcp', ip: '0.0.0.0', port: 9902 },
    { id: 'uk', name: 'UK mux', type: 'edi-tcp', port: 13000 },
    { id: 'tx', name: 'TX', type: 'edi-udp', destination: '10.0.0.2', port: 12000, sourcePort: 13001 },
  ], { monitorPort: 9901, ediOptions: { pft: true, fec: 2 } });
  const mux = `general {\n    dabmode 1\n}\nsubchannels {\n    sub_1 {\n        bitrate 96\n    }\n    sub_spi {\n        type packet\n        bitrate 16\n    }\n}\noutputs {\n${lines.join('\n')}\n}\n`;
  const { bitrates, outputs } = muxOutputsFromConfig(mux);
  assert.deepEqual(bitrates, [96, 16]);
  const by = (k, p) => outputs.find((o) => o.kind === k && o.port === p);
  assert.ok(by('zmq', 18081) && by('zmq', 18082));
  assert.equal(by('eti', 9902).monitor, false);
  assert.equal(by('eti', 9902).id, 'eti1');
  assert.equal(by('zmq', 18082).id, 'old');
  assert.equal(by('eti', 9901).monitor, true);
  assert.deepEqual({ ...by('edi', 13000) }, { kind: 'edi', id: 'uk', proto: 'tcp', port: 13000, pft: true, fec: 2 });
  assert.equal(by('edi', 12000).proto, 'udp');
  assert.equal(by('edi', 12000).dest, '10.0.0.2');
});

const MUX = `subchannels {\n    sub_1 {\n        bitrate 96\n    }\n}\noutputs {\n    throttle "simul://"\n    edi {\n        destinations {\n            uk {\n                protocol tcp\n                listenport 13000\n            }\n            tx {\n                protocol udp\n                destination "10.0.0.2"\n                port 12000\n                sourceport 13001\n            }\n        }\n        enable_pft false\n    }\n    dablin "tcp://0.0.0.0:9901"\n}\n`;
const ss = (acked1, acked2) => `0 0 192.168.1.10:13000 203.0.113.5:40000\n\t cubic bytes_sent:${acked1 + 10} bytes_acked:${acked1} bytes_received:5\n0 0 127.0.0.1:9901 127.0.0.1:50000\n\t cubic bytes_acked:${acked2}\n0 0 192.168.1.10:13000 192.168.1.10:41000\n\t cubic bytes_acked:${acked2}\n`;

test('parseSsConnections reads ports, peer and acknowledged bytes (IPv4 / IPv6)', () => {
  const c = parseSsConnections(ss(1000, 5) + '0 0 [::ffff:192.168.1.10]:13000 [2001:db8::1]:4444\n\t bytes_acked:7\n');
  assert.deepEqual(c.map((x) => [x.localPort, x.peer, x.bytes]), [[13000, '203.0.113.5', 1000], [9901, '127.0.0.1', 5], [13000, '192.168.1.10', 5], [13000, '2001:db8::1', 7]]);
});

test('muxNetOut: rate from two readings, loopback left out, UDP estimated, off air = estimate only', async () => {
  _resetMuxNetOut();
  let reading = ss(1000, 0);
  const fake = async (ports) => { assert.deepEqual(ports, [13000, 9901]); return reading; };
  const a = await muxNetOut({ muxText: MUX, running: true, now: 10000, ss: fake });
  const uk = a.outputs.find((o) => o.id === 'uk');
  assert.deepEqual(uk.clients, [{ peer: '203.0.113.5', kbps: null }]);   // first reading: no rate yet; this PC via its LAN address left out
  reading = ss(1000 + 20000, 999999);
  const early = await muxNetOut({ muxText: MUX, running: true, now: 12000, ss: fake });
  assert.equal(early.outputs.find((o) => o.id === 'uk').clients[0].kbps, null, 'window shorter than 4 s: no rate yet');
  reading = ss(1000 + 150000, 999999);                                    // 150 kB in 4 s = 300 kbit/s
  const b = await muxNetOut({ muxText: MUX, running: true, now: 14000, ss: fake });
  assert.equal(b.outputs.find((o) => o.id === 'uk').clients[0].kbps, 300);
  assert.equal(b.outputs.find((o) => o.monitor).clients.length, 0);        // local player: not counted
  assert.equal(b.totalKbps, Math.round(300 + estimateOutputKbps('edi', [96])));   // + UDP estimate
  reading = ss(1000 + 160000, 0);                                         // 1 s later: last rate kept
  assert.equal((await muxNetOut({ muxText: MUX, running: true, now: 15600, ss: fake })).outputs.find((o) => o.id === 'uk').clients[0].kbps, 300);
  const off = await muxNetOut({ muxText: MUX, running: false, now: 20000, ss: async () => { throw new Error('ss must not run off air'); } });
  assert.equal(off.totalKbps, 0);
  assert.equal(off.measured, false);
  assert.ok(off.outputs.every((o) => o.clients.length === 0 && o.estimateKbps > 0));
});

test('muxNetOut: ss failure keeps the estimate', async () => {
  _resetMuxNetOut();
  const v = await muxNetOut({ muxText: MUX, running: true, now: 1, ss: async () => null });
  assert.equal(v.measured, false);
  assert.ok(v.outputs.find((o) => o.id === 'uk').estimateKbps > 0);
});
