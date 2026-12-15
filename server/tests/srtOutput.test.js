// EDI over SRT output (NETWORK mode, type 'edi-srt'): validation, .mux lines (EDI/UDP to the local relay,
// PFT forced) and the srt-live-transmit relay started / restarted by appState. Fake process manager:
// nothing is spawned.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOutputs, validateOutputs, buildOutputLines } from '../src/odr/outputs.js';
import { AppState, SRT_RETRY_MS, srtLossReport, SRT_LOSS_WARN_MS, SRT_LOSS_INFO_MS } from '../src/appState.js';

const srt = (o = {}) => ({ id: 'srt1', name: 'TX SRT', type: 'edi-srt', enabled: true, port: 9000, latency: 1000, passphrase: '', localPort: 12100, ...o });

describe('EDI over SRT output: settings and .mux', () => {
  it('defaults and validation', () => {
    const [o] = normalizeOutputs([{ type: 'edi-srt', id: 's' }]);
    assert.deepEqual({ port: o.port, latency: o.latency, passphrase: o.passphrase, localPort: o.localPort }, { port: 9000, latency: 1000, passphrase: '', localPort: 12100 });
    assert.deepEqual(validateOutputs(normalizeOutputs([srt()])), []);
    assert.deepEqual(validateOutputs(normalizeOutputs([srt({ passphrase: 'abcdef-12345' })])), []);
    const err = (o) => validateOutputs(normalizeOutputs([srt(o)])).join(' ');
    assert.match(err({ passphrase: 'short' }), /passphrase/);
    assert.match(err({ passphrase: 'has&ampersand-in-it' }), /passphrase/);   // would break the srt:// address
    assert.match(err({ latency: 5 }), /latency/);
    assert.match(err({ localPort: 9000 }), /must differ/);
    assert.match(validateOutputs(normalizeOutputs([srt(), { id: 'e', name: 'EDI', type: 'edi-tcp', port: 12100 }])).join(' '), /12100/);
  });

  it('.mux: EDI/UDP to 127.0.0.1:localPort, PFT forced without FEC; the FEC chosen is kept when PFT is on', () => {
    const lines = buildOutputLines(normalizeOutputs([srt()])).join('\n');
    assert.match(lines, /srt1 \{\n\s+protocol udp\n\s+destination "127\.0\.0\.1"\n\s+port 12100\n\s+sourceport 0\n\s+\}/);
    assert.match(lines, /enable_pft true\n\s+fec 0/);
    const withPft = buildOutputLines(normalizeOutputs([srt()]), { ediOptions: { pft: true, fec: 2 } }).join('\n');
    assert.match(withPft, /enable_pft true\n\s+fec 2/);
  });

  it('without an SRT output the outputs block is unchanged', () => {
    const list = [{ id: 'e', name: 'EDI', type: 'edi-tcp', port: 13000 }, { id: 'z', name: 'EasyDAB', type: 'zmq', port: 18081 }];
    const lines = buildOutputLines(normalizeOutputs(list)).join('\n');
    assert.match(lines, /enable_pft false/);
    assert.ok(!lines.includes('127.0.0.1'));
  });
});

function fakeState(outputs, { binary = true } = {}) {
  const logs = [], spawned = [];
  const procs = new Map();
  const f = {
    muxRunning: true, _muxGen: 1,
    settings: { dabmux: { txMode: 'NETWORK', outputs } },
    logger: { line: (scope, msg, lvl = 'INFO') => logs.push(`${lvl} ${msg}`) },
    pm: {
      binaryExists: () => binary,
      isRunning: (k) => procs.has(k),
      spawn(key, bin, args, opts) { procs.set(key, opts); spawned.push({ key, bin, args, opts }); },
    },
  };
  for (const m of ['_startSrtRelays', '_spawnSrtRelay', 'srtStatus']) f[m] = AppState.prototype[m].bind(f);
  return { f, logs, spawned, procs };
}

describe('EDI over SRT relay (appState)', () => {
  it('one srt-live-transmit per SRT output ON, listener, passphrase only in the environment', () => {
    const { f, spawned } = fakeState([srt({ passphrase: 'secret-pass-123' }), srt({ id: 'srt2', enabled: false, port: 9001, localPort: 12101 })]);
    f._startSrtRelays();
    assert.equal(spawned.length, 1);
    const { key, bin, args, opts } = spawned[0];
    assert.equal(key, 'mux:srt:srt1');
    assert.equal(bin, '/bin/sh');
    assert.ok(args[1].startsWith('srt-live-transmit -s:1000 -pf:json "udp://127.0.0.1:12100" "srt://:9000?mode=listener&latency=1000&passphrase=$SRT_PASS" 2>&1 | sed '));
    assert.ok(!args.join(' ').includes('secret-pass-123'));   // spawn() logs its arguments
    assert.equal(opts.env.SRT_PASS, 'secret-pass-123');
    assert.deepEqual(f.srtStatus().srt1, { running: true, connected: false, sinceMs: f._srtState.srt1.sinceMs, restarts: 0, error: null, rejectMs: 0 });
  });

  it('no passphrase → no passphrase parameter; not NETWORK mode → nothing started', () => {
    const { f, spawned } = fakeState([srt()]);
    f._startSrtRelays();
    assert.ok(spawned[0].args[1].includes('"srt://:9000?mode=listener&latency=1000"'));   // no passphrase parameter
    const legacy = fakeState([srt()]);
    legacy.f.settings.dabmux.txMode = 'EASYDAB';
    legacy.f._startSrtRelays();
    assert.equal(legacy.spawned.length, 0);
  });

  it('connected / disconnected from the relay messages (logged)', () => {
    const { f, spawned, logs } = fakeState([srt()]);
    f._startSrtRelays();
    spawned[0].opts.onStderr('Accepted SRT target connection');
    assert.equal(f.srtStatus().srt1.connected, true);
    spawned[0].opts.onStderr('SRT target disconnected');
    assert.equal(f.srtStatus().srt1.connected, false);
    assert.ok(logs.some((l) => /^INFO .*transmitter connected/.test(l)));
    assert.ok(logs.some((l) => /^WARN .*transmitter disconnected/.test(l)));
    // wrong passphrase: reported (once a minute), not kept as an error of the relay
    spawned[0].opts.onStderr('newConnection: connection rejected due to: INTERNAL REJECTION - ERROR:BADSECRET');
    spawned[0].opts.onStderr('REJECT reported from HS processing: Incorrect passphrase - not processing further');
    assert.equal(logs.filter((l) => /wrong passphrase/.test(l)).length, 1);
    assert.ok(f.srtStatus().srt1.rejectMs > 0);
    assert.equal(f.srtStatus().srt1.error, null);
  });

  it('relay stopped ON AIR → started again after SRT_RETRY_MS; not after a Stop', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { f, spawned, procs, logs } = fakeState([srt()]);
    f._startSrtRelays();
    procs.delete('mux:srt:srt1');
    spawned[0].opts.onExit(1);
    assert.ok(logs.some((l) => /^WARN .*relay stopped \(code=1\)/.test(l)));
    t.mock.timers.tick(SRT_RETRY_MS);
    assert.equal(spawned.length, 2);
    assert.equal(f.srtStatus().srt1.restarts, 1);
    // Stop: muxRunning false (and _muxGen bumped) → no restart
    f.muxRunning = false; f._muxGen = 2;
    procs.delete('mux:srt:srt1');
    spawned[1].opts.onExit(null);
    t.mock.timers.tick(SRT_RETRY_MS);
    assert.equal(spawned.length, 2);
  });

  it('srt-live-transmit missing: ERROR logged, nothing spawned, never throws', () => {
    const { f, spawned, logs } = fakeState([srt()], { binary: false });
    f._startSrtRelays();
    assert.equal(spawned.length, 0);
    assert.ok(logs.some((l) => /^ERROR .*srt-live-transmit not found/.test(l)));
    assert.match(f.srtStatus().srt1.error, /srt-tools/);
  });
});

describe('SRT: alerts off for the output', () => {
  it('transmitter disconnected → INFO instead of WARN, read from the saved settings', () => {
    const { f, logs, spawned } = fakeState([srt()]);
    f._startSrtRelays();
    spawned[0].opts.onStderr('SRT target disconnected');
    assert.ok(logs.some((l) => /^WARN .*transmitter disconnected$/.test(l)));
    f.settings.dabmux.outputs[0].alerts = false;   // changed ON AIR: no relay restart needed
    spawned[0].opts.onStderr('SRT target disconnected');
    assert.ok(logs.some((l) => /^INFO .*transmitter disconnected \(alerts off for this output\)$/.test(l)));
  });
});

describe('SRT link losses (relay stats)', () => {
  const stat = (lost, resent, dropped) => JSON.stringify({ sid: 1, send: { packets: 1000, packetsLost: lost, packetsRetransmitted: resent, packetsDropped: dropped } });

  it('not a stats line → null; clean link → nothing to log', () => {
    const st = {};
    assert.equal(srtLossReport(st, 'Accepted SRT target connection', 0), null);
    assert.equal(srtLossReport(st, '{broken', 0), null);
    assert.equal(srtLossReport(st, stat(0, 0, 0), 1000), '');
  });

  it('dropped packets → WARN at most every minute, counts summed meanwhile', () => {
    const st = {};
    const t0 = SRT_LOSS_WARN_MS;   // first report possible at once (no previous log)
    const r1 = srtLossReport(st, stat(5, 5, 2), t0);
    assert.equal(r1.level, 'WARN');
    assert.match(r1.msg, /^2 packet\(s\) dropped .* 5 lost \/ 5 resent/);
    assert.equal(srtLossReport(st, stat(1, 1, 3), t0 + 30000), '');
    const r2 = srtLossReport(st, stat(1, 1, 0), t0 + SRT_LOSS_WARN_MS);
    assert.match(r2.msg, /^3 packet\(s\) dropped .* 2 lost \/ 2 resent in 1 min/);
  });

  it('lost but resent only → INFO at most every 10 min', () => {
    const st = {};
    const t0 = SRT_LOSS_INFO_MS;
    assert.equal(srtLossReport(st, stat(4, 4, 0), t0).level, 'INFO');
    assert.equal(srtLossReport(st, stat(4, 4, 0), t0 + SRT_LOSS_WARN_MS), '');
    const r = srtLossReport(st, stat(1, 1, 0), t0 + SRT_LOSS_INFO_MS);
    assert.equal(r.level, 'INFO');
    assert.match(r.msg, /^5 packet\(s\) lost on the way and resent in 10 min/);
  });

  it('relay: stats lines go to the loss report, never to the log as they are', () => {
    const { f, logs, spawned } = fakeState([srt()]);
    f._startSrtRelays();
    spawned[0].opts.onStderr(stat(0, 0, 0));
    assert.equal(logs.length, logs.filter((l) => !l.includes('"sid"')).length);
    assert.equal(f.srtStatus().srt1.error, null);
    spawned[0].opts.onStderr(stat(3, 3, 1));
    assert.ok(logs.some((l) => /^WARN .*1 packet\(s\) dropped/.test(l)));
  });
});
