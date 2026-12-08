// tests/backupRetryMain.test.js
// On the backup, 2 stops in a row without a stable run → the watchdog tries the main stream again.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { backupRetryMainDue } from '../src/appState.js';

describe('backupRetryMainDue', () => {
  it('on backup, 2 crashes in a row → try main', () => {
    assert.equal(backupRetryMainDue(2, false, true, true), true);
    assert.equal(backupRetryMainDue(3, false, true, true), true);
  });
  it('on backup, 1 crash → restart on backup (unchanged)', () => {
    assert.equal(backupRetryMainDue(1, false, true, true), false);
    assert.equal(backupRetryMainDue(0, false, true, true), false);
  });
  it('on main → never (crash failover handles it)', () => {
    assert.equal(backupRetryMainDue(5, true, true, true), false);
  });
  it('no distinct backup → never', () => {
    assert.equal(backupRetryMainDue(5, false, false, true), false);
    assert.equal(backupRetryMainDue(5, false, '', true), false);
  });
  it('"Switch to backup on failure: No" → never', () => {
    assert.equal(backupRetryMainDue(5, false, true, false), false);
  });
});
