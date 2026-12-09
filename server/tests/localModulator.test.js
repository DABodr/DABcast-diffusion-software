// Watchdog supervision of the local modulator (SDR / HackRF): broken or stalled chain → reported once,
// restarted every 30 s, "transmitting again" when it sends frames again. Fake process manager and a fake
// odr-dabmod remote control (telnet) server: nothing is spawned, nothing is transmitted.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { AppState } from '../src/appState.js';
import { parseRcReply, getDabmodValue, setDabmodValue } from '../src/odr/dabmodRc.js';

describe('odr-dabmod remote control client', () => {
  it('reads the value between the prompts', () => {
    assert.equal(parseRcReply("ODR-DabMod Remote Control CLI\nWrite 'help' for help.\n**********\n> 1499> "), '1499');
    assert.equal(parseRcReply('ODR-DabMod Remote Control CLI\n**********\n> '), null, 'reply not received yet');
  });
});

describe('local modulator supervision (watchdog)', () => {
  let server;
  let frames = '0';
  before(async () => {
    server = net.createServer((sock) => {
      sock.write("ODR-DabMod Remote Control CLI\nWrite 'help' for help.\n**********\n> ");
      sock.on('data', () => sock.write(`${frames}> `));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  });
  after(() => server.close());

  // a fake AppState: only what _superviseLocalModulator uses
  function fake({ type = 'sdr', alive = { 'mux:odr-dabmod': true } } = {}) {
    const lines = [];
    const spawned = [];
    const f = {
      muxRunning: true,
      muxStatus: 'on',
      lastError: null,
      _modState: null,
      dabmodRcPort: server.address().port,
      logger: {
        line: (scope, msg, lvl = 'INFO') => lines.push(`${lvl} ${msg}`),
        recovery: (kind, scope, msg) => lines.push(`INFO ${msg}`, `RECOVERY ${kind}`),   // Telegram ✅ RESOLVED (option)
      },
      _logRecovery: AppState.prototype._logRecovery,
      pm: {
        alive,
        isRunning: (k) => Boolean(alive[k]),
        stop: async (k) => { delete alive[k]; },
      },
      _localHackrf: () => ({ hk: { type, dabBlock: '7A' }, ediPort: 13090 }),
      _localSoapy: () => type === 'sdr',
      _otherOutputsOn: () => f.others === true,
      _spawnLocalModulator: () => { spawned.push(Date.now()); alive['mux:odr-dabmod'] = true; if (type !== 'sdr') alive['mux:hackrf_transfer'] = true; },
      lines,
      spawned,
    };
    f.tick = () => AppState.prototype._superviseLocalModulator.call(f);
    return f;
  }

  it('the remote control client reads the fake server', async () => {
    frames = '42';
    assert.equal(await getDabmodValue('sdr', 'frames', { port: server.address().port }), '42');
    assert.equal(await getDabmodValue('sdr', 'frames', { port: 1 }), null, 'not reachable = null');
  });

  it('SDR stalled (frames stop): reported once, restarted, back on air when frames move again', async () => {
    const f = fake();
    frames = '100';
    await f.tick();
    assert.equal(f._modState.lastFrames, 100);
    assert.equal(f.lines.length, 0, 'sending frames: nothing logged');
    // 16 s without a new frame
    f._modState.lastProgressMs -= 16000;
    await f.tick();
    assert.equal(f.muxStatus, 'fail');
    assert.match(f.lastError, /SDR stalled: no frame sent/);
    assert.equal(f.lines.filter((l) => l.startsWith('ERROR')).length, 1, 'one ERROR per incident');
    assert.equal(f.spawned.length, 1, 'odr-dabmod restarted at once');
    // still stuck (counter restarted at 0 and stays there): no new ERROR, next restart only after 30 s
    frames = '0';
    await f.tick();
    f._modState.lastProgressMs -= 16000;
    await f.tick();
    assert.equal(f.spawned.length, 1, 'retry waits 30 s');
    assert.equal(f.lines.filter((l) => l.startsWith('ERROR')).length, 1);
    f._modState.restartAfterMs = 0;
    await f.tick();
    assert.equal(f.spawned.length, 2, 'retried after 30 s');
    // device back: frames move again
    frames = '25';
    await f.tick();
    assert.equal(f.muxStatus, 'on');
    assert.ok(f.lines.some((l) => /^INFO SDR transmitting again/.test(l)));
    assert.ok(f.lines.includes('RECOVERY outputs'), 'sent as a recovery (Telegram ✅ RESOLVED when its option is on)');
    assert.equal(f._modState.failing, false);
  });

  it('other outputs on air (EasyDAB…): the mux stays ON AIR, no popup; restarted all the same', async () => {
    const f = fake({ alive: {} });   // odr-dabmod dead
    f.others = true;
    await f.tick();
    assert.equal(f.muxStatus, 'on');
    assert.equal(f.lastError, null);
    assert.equal(f._modState.failing, true, 'shown on the SDR output (/api/mux/outputs local.failing)');
    assert.equal(f.lines.filter((l) => l.startsWith('ERROR')).length, 1, 'still logged (Telegram)');
    assert.equal(f.spawned.length, 1);
  });

  it('remote control not reachable: no verdict, nothing restarted', async () => {
    const f = fake();
    f.dabmodRcPort = 1;
    f._modState = { lastFrames: 5, lastProgressMs: Date.now() - 60000, failing: false, failingSinceMs: 0, restartAfterMs: 0, attempts: 0 };
    await f.tick();
    assert.equal(f.spawned.length, 0);
    assert.equal(f.muxStatus, 'on');
  });

  it('hackrf_transfer chain broken: restarted, back on air after 10 s alive', async () => {
    const f = fake({ type: 'hackrf', alive: { 'mux:odr-dabmod': true } });   // hackrf_transfer died
    await f.tick();
    assert.match(f.lastError, /HACKRF chain broken: dabmod=true hackrf=false/);
    assert.equal(f.spawned.length, 1);
    assert.ok(!f.pm.alive['mux:odr-dabmod'] || f.spawned.length === 1, 'odr-dabmod stopped then respawned with hackrf_transfer');
    await f.tick();
    assert.equal(f._modState.failing, true, 'not yet 10 s alive');
    f._modState.restartedMs -= 11000;
    await f.tick();
    assert.equal(f._modState.failing, false);
    assert.equal(f.muxStatus, 'on');
  });

  it('Stop pressed during the supervision: never spawns', async () => {
    const f = fake({ alive: {} });   // odr-dabmod dead
    f.pm.stop = async () => { f.muxRunning = false; };   // stopMux happened while stopping
    await f.tick();
    assert.equal(f.spawned.length, 0);
  });
});

describe('odr-dabmod remote control: live settings (SDR Apply now)', () => {
  let server;
  const received = [];
  const values = { 'sdr txgain': '61', 'sdr freq': '197648000' };
  before(async () => {
    server = net.createServer((sock) => {
      sock.write("ODR-DabMod Remote Control CLI\n**********\n> ");
      sock.on('data', (d) => {
        const line = String(d).trim();
        received.push(line);
        const [verb, c, p, v] = line.split(' ');
        if (verb === 'set' && `${c} ${p}` in values) { values[`${c} ${p}`] = v; sock.write('ok> '); }
        else if (verb === 'set') sock.write(`error: parameter ${p} not exported> `);
        else sock.write(`${values[`${c} ${p}`] ?? 'error'}> `);
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  });
  after(() => server.close());
  const opts = () => ({ port: server.address().port });

  it('sets a value, then reads it back', async () => {
    assert.deepEqual(await setDabmodValue('sdr', 'txgain', '40', opts()), { ok: true, reply: 'ok' });
    assert.equal(await getDabmodValue('sdr', 'txgain', opts()), '40');
  });
  it('an error reply is not reported as applied', async () => {
    assert.equal((await setDabmodValue('sdr', 'bogus', '1', opts())).ok, false);
  });
  it('never sends a line break or a second command', async () => {
    const before = received.length;
    for (const v of ['40\nset sdr freq 1', '40; rm', '', 'a b']) assert.equal((await setDabmodValue('sdr', 'txgain', v, opts())).ok, false);
    assert.equal(received.length, before, 'nothing sent to odr-dabmod');
  });
});

// hackrf_transfer reports no HackRF at Start: the mux stopped even with other outputs on air (EasyDAB…)
describe('HackRF missing at start', () => {
  async function start(others) {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-hk-'));
    const spawns = {};
    const lines = [];
    const f = {
      muxRunning: true, muxStatus: 'on', lastError: null, _modRestarting: false,
      _modState: { lastFrames: -1, lastProgressMs: Date.now(), failing: false, failingSinceMs: 0, restartAfterMs: 0, attempts: 0 },
      dataDir: dir, runtimeDir: dir,
      logger: { line: (scope, msg, lvl = 'INFO') => lines.push(`${lvl} ${msg}`) },
      pm: { spawn: (key, bin, args, opts) => { spawns[key] = opts; } },
      _localSoapy: () => false,
      _otherOutputsOn: () => others,
      stopped: 0,
      stopMux: async () => { f.stopped++; },
    };
    AppState.prototype._spawnLocalModulator.call(f, { hk: { type: 'hackrf', dabBlock: '7A', txGain: 20 }, ediPort: 13090 });
    spawns['mux:hackrf_transfer'].onStderr('hackrf_open() failed: HackRF not found (-5)');
    fs.rmSync(dir, { recursive: true, force: true });
    return { f, lines };
  }

  it('other outputs on: the mux stays ON AIR, the HackRF output fails, the watchdog retries in 30 s', async () => {
    const { f, lines } = await start(true);
    assert.equal(f.stopped, 0, 'mux not stopped');
    assert.equal(f.muxStatus, 'on');
    assert.equal(f.lastError, null);
    assert.equal(f._modState.failing, true, 'shown on the HackRF output, reported once');
    assert.ok(f._modState.restartAfterMs - Date.now() > 25000, 'next try in 30 s');
    assert.ok(lines.some((l) => l === 'ERROR HackRF not detected — please connect HackRF device'));
  });

  it('HackRF alone: Start fails as before', async () => {
    const { f } = await start(false);
    assert.equal(f.stopped, 1);
    assert.equal(f.muxStatus, 'fail');
    assert.match(f.lastError, /HackRF not detected/);
  });
});
