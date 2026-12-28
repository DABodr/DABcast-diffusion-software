// Frozen odr-dabmux (process alive, no frame sent any more): one alert, one recovery line, no action
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { MuxAlive, probeEti } from '../src/muxAlive.js';

function setup() {
  let t = 1000000, answer = true;
  const lines = [];
  const logger = { line: (s, m, l = 'INFO') => lines.push(`${l} ${m}`), recovery: (k, s, m) => lines.push(`RECOVERY ${m}`) };
  const m = new MuxAlive({ logger, now: () => t, probe: async () => answer });
  const tick = async (a, o = {}) => { t += 10000; answer = a; await m.tick({ running: true, runKey: 1, port: 1, ...o }); };
  return { m, lines, tick };
}

describe('frozen odr-dabmux', () => {
  it('no frame for 30 s → one ERROR; frames again → one recovery line', async () => {
    const { m, lines, tick } = setup();
    await tick(true);
    for (let i = 0; i < 3; i++) await tick(false);
    assert.equal(lines.length, 0, '20 s: not yet');
    for (let i = 0; i < 4; i++) await tick(false);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^ERROR odr-dabmux is frozen.* 30 s/);
    assert.equal(m.frozen, true);
    await tick(true);
    assert.match(lines[1], /^RECOVERY odr-dabmux sends frames again/);
    assert.equal(m.frozen, false);
  });
  it('short pause, monitoring output not reachable, mux off: no alert', async () => {
    const { lines, tick } = setup();
    for (const a of [false, false, true, false, false, null, false, false]) await tick(a);
    for (let i = 0; i < 6; i++) await tick(null);
    for (let i = 0; i < 6; i++) await tick(false, { running: false });
    for (let i = 0; i < 6; i++) await tick(false, { runKey: i + 2 });
    assert.deepEqual(lines, []);
  });
  it('restarted by hand after the alert: recovery line with the first frame of the new run', async () => {
    const { m, lines, tick } = setup();
    for (let i = 0; i < 4; i++) await tick(false);
    await tick(false, { running: false });
    assert.equal(m.frozen, false);
    await tick(true, { runKey: 2 });
    assert.match(lines[1], /^RECOVERY/);
  });
  it('probe: data = true, silent server = false, closed port = null', async () => {
    const run = async (onConn) => {
      const srv = net.createServer(onConn);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const { port } = srv.address();
      const v = await probeEti(port, { timeoutMs: 200 });
      await new Promise((r) => srv.close(r));
      return [v, port];
    };
    assert.equal((await run((s) => s.write('x')))[0], true);
    const [silent, port] = await run((s) => s.on('error', () => {}));
    assert.equal(silent, false);
    assert.equal(await probeEti(port, { timeoutMs: 200 }), null);
  });
});
