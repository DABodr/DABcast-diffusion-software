// Watchdog: odr-dabmux input underruns (audio gaps on air) are logged — at most one WARN line per service
// every 5 min, start-up prebuffering ignored. Log only: no action on the encoder.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { underrunReport, underrunRise } from '../src/appState.js';

describe('underrunReport — log the rise of the dabmux underrun counter', () => {
  const T0 = 1_000_000;
  const MIN = 60000;

  it('ignores the first minute of an input (start-up prebuffering underruns)', () => {
    const t = {};
    assert.equal(underrunReport(t, 0, T0), null);
    assert.equal(underrunReport(t, 40, T0 + 30000), null);
    assert.equal(underrunReport(t, 80, T0 + 59000), null);
    assert.equal(underrunReport(t, 80, T0 + MIN), null);   // settled, no new underrun
  });

  it('reports the rise once settled, then at most every 5 min with the rise since the last line', () => {
    const t = {};
    underrunReport(t, 80, T0);
    underrunReport(t, 80, T0 + MIN);
    assert.deepEqual(underrunReport(t, 85, T0 + 2 * MIN), { delta: 5, sinceMs: 2 * MIN, total: 85 });
    assert.equal(underrunReport(t, 90, T0 + 3 * MIN), null);   // within 5 min of the last line
    assert.equal(underrunReport(t, 97, T0 + 6 * MIN), null);
    assert.deepEqual(underrunReport(t, 99, T0 + 7 * MIN), { delta: 14, sinceMs: 5 * MIN, total: 99 });
  });

  it('says nothing while the counter does not rise', () => {
    const t = {};
    underrunReport(t, 10, T0);
    for (let m = 1; m <= 30; m++) assert.equal(underrunReport(t, 10, T0 + m * MIN), null);
  });

  it('restarts from the new value when the counter goes back (dabmux restarted), unknown value ignored', () => {
    const t = {};
    underrunReport(t, 500, T0);
    underrunReport(t, 500, T0 + MIN);
    assert.equal(underrunReport(t, 3, T0 + 2 * MIN), null);
    assert.deepEqual(underrunReport(t, 4, T0 + 3 * MIN), { delta: 1, sinceMs: MIN, total: 4 });
    assert.equal(underrunReport(t, undefined, T0 + 9 * MIN), null);
  });
});

describe('underrunRise — rise per watchdog tick for the web page badge', () => {
  const T0 = 1_000_000;
  it('0 during the first minute, then the rise since the previous tick', () => {
    const t = {};
    assert.equal(underrunRise(t, 10, T0), 0);
    assert.equal(underrunRise(t, 50, T0 + 30000), 0);   // start-up prebuffering
    assert.equal(underrunRise(t, 50, T0 + 60000), 0);
    assert.equal(underrunRise(t, 57, T0 + 65000), 7);
    assert.equal(underrunRise(t, 57, T0 + 70000), 0);
  });
  it('counter back to a lower value (dabmux restarted) or unknown: 0', () => {
    const t = {};
    underrunRise(t, 100, T0);
    underrunRise(t, 100, T0 + 60000);
    assert.equal(underrunRise(t, 2, T0 + 65000), 0);
    assert.equal(underrunRise(t, 5, T0 + 70000), 3);
    assert.equal(underrunRise(t, undefined, T0 + 75000), 0);
  });
  it('shares the start-up time with underrunReport (same track)', () => {
    const t = {};
    underrunReport(t, 0, T0);
    assert.equal(underrunRise(t, 0, T0 + 61000), 0);
    assert.equal(underrunRise(t, 4, T0 + 66000), 4);
  });
});
