// Watchdog stream checks run together, real encoder run time, station logo retried with a growing delay
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkStreams, encoderRanMs, slsRetryDue, noteSlsFailure, SLS_RETRY_MIN_MS, SLS_RETRY_MAX_MS, streamChecksDue, STREAM_CHECK_IDLE_MS } from '../src/appState.js';

describe('checkStreams — HTTP checks of the watchdog', () => {
  it('runs the checks at the same time: one tick lasts as long as the slowest check', async () => {
    const slow = (u) => new Promise((r) => setTimeout(() => r(!u.includes('down')), 200));
    const urls = Array.from({ length: 18 }, (_, i) => `https://down${i}.example/a`).concat('https://up.example/a');
    const t0 = Date.now();
    const m = await checkStreams(urls, slow);
    assert.ok(Date.now() - t0 < 1000, 'sequential checks would take 3.8 s');
    assert.equal(m.get('https://up.example/a'), true);
    assert.equal(m.get('https://down0.example/a'), false);
  });

  it('checks an address once, ignores empty ones, and counts a failing check as down', async () => {
    let calls = 0;
    const check = async (u) => { calls++; if (u.includes('boom')) throw new Error('x'); return true; };
    const m = await checkStreams(['http://a', 'http://a', null, '', 'http://boom'], check);
    assert.equal(calls, 2);
    assert.equal(m.get('http://a'), true);
    assert.equal(m.get('http://boom'), false);
    assert.equal(m.has(''), false);
  });
});

describe('encoderRanMs — run time logged when an encoder dies', () => {
  it('stops at the real exit, not at the tick that notices it', () => {
    assert.equal(encoderRanMs({ lastStartMs: 1000, encExitMs: 11000 }, 221000), 10000);
  });
  it('ignores the exit of the encoder before (stopped for a restart)', () => {
    assert.equal(encoderRanMs({ lastStartMs: 5000, encExitMs: 4000 }, 9000), 4000);
  });
  it('is 0 without a start time', () => {
    assert.equal(encoderRanMs({}, 9000), 0);
  });
});

describe('station logo download — retry delay', () => {
  const URL = 'https://example.org/logo.png';
  it('downloads at once the first time and for a new address', () => {
    const rt = {};
    assert.equal(slsRetryDue(rt, URL, 0), true);
    noteSlsFailure(rt, URL, 0);
    assert.equal(slsRetryDue(rt, 'https://example.org/other.png', 1), true);
  });
  it('waits 1 min, then doubles the delay up to 1 h', () => {
    const rt = {};
    let now = 0;
    const delays = [];
    for (let i = 0; i < 9; i++) {
      const d = noteSlsFailure(rt, URL, now);
      delays.push(d);
      assert.equal(slsRetryDue(rt, URL, now + d - 1), false);
      assert.equal(slsRetryDue(rt, URL, now + d), true);
      now += d;
    }
    assert.equal(delays[0], SLS_RETRY_MIN_MS);
    assert.equal(delays[1], 2 * SLS_RETRY_MIN_MS);
    assert.equal(delays.at(-1), SLS_RETRY_MAX_MS);
  });
  it('starts the delay again at 1 min for another address', () => {
    const rt = {};
    noteSlsFailure(rt, URL, 0); noteSlsFailure(rt, URL, 0);
    assert.equal(noteSlsFailure(rt, 'https://example.org/b.png', 0), SLS_RETRY_MIN_MS);
  });
});

describe('streamChecksDue — which streams a tick asks for', () => {
  const M = 'https://main.example/s', B = 'https://backup.example/s';
  const now = 1_000_000;
  it('encoder running on main: main never checked (trusted), backup every 15 s', () => {
    assert.deepEqual(streamChecksDue({ mainUri: M, backupUri: B, activeUri: M, encAlive: true, lastCheck: {}, now }), [B]);
    const recent = { [B]: { ok: true, at: now - (STREAM_CHECK_IDLE_MS - 1000) } };
    assert.deepEqual(streamChecksDue({ mainUri: M, backupUri: B, activeUri: M, encAlive: true, lastCheck: recent, now }), []);
    const old = { [B]: { ok: true, at: now - STREAM_CHECK_IDLE_MS } };
    assert.deepEqual(streamChecksDue({ mainUri: M, backupUri: B, activeUri: M, encAlive: true, lastCheck: old, now }), [B]);
  });
  it('encoder running on backup: backup never checked, main every 15 s (return to main)', () => {
    assert.deepEqual(streamChecksDue({ mainUri: M, backupUri: B, activeUri: B, encAlive: true, now }), [M]);
  });
  it('encoder down: every stream, every tick (failure / switch decisions), as before', () => {
    const recent = { [M]: { ok: true, at: now - 1000 }, [B]: { ok: true, at: now - 1000 } };
    assert.deepEqual(streamChecksDue({ mainUri: M, backupUri: B, activeUri: M, encAlive: false, lastCheck: recent, now }), [M, B]);
  });
  it('backup equal to main, or none: one stream only, not checked while the encoder runs', () => {
    assert.deepEqual(streamChecksDue({ mainUri: M, backupUri: M, activeUri: M, encAlive: true, now }), []);
    assert.deepEqual(streamChecksDue({ mainUri: M, backupUri: null, activeUri: null, encAlive: false, now }), [M]);
  });
  it('15 s + one 6 s check + one 5 s tick stays under the 30 s after which the backup dot turns red', () => {
    assert.ok(STREAM_CHECK_IDLE_MS + 6000 + 5000 < 30000);
  });
});
