// tests/restartService.test.js
// Manual "Restart on main / backup" of one service ON AIR (service dialog buttons).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppState } from '../src/appState.js';

function fake(svcOver = {}, muxRunning = true) {
  const st = Object.create(AppState.prototype);
  const svc = { id: 'F001', enabled: true, input: { mode: 'GSTREAMER', uri: 'http://main', backupUri: 'http://backup' }, ...svcOver };
  st.preset = { services: [svc] };
  st.muxRunning = muxRunning;
  st._switchLocks = new Map();
  st.serviceRuntime = new Map([['F001', { consecutiveCrashes: 2, encLastError: 'boom' }]]);
  st.logger = { line() {} };
  st.switched = [];
  st._switchServiceUri = async (s, uri) => { st.switched.push(uri); };
  return st;
}

describe('restartService', () => {
  it('restarts on main or backup, crash count cleared', async () => {
    const st = fake();
    await st.restartService('F001', 'main');
    await st.restartService('F001', 'backup');
    assert.deepEqual(st.switched, ['http://main', 'http://backup']);
    assert.equal(st.serviceRuntime.get('F001').consecutiveCrashes, 0);
    assert.equal(st.serviceRuntime.get('F001').encLastError, null);
  });
  it('refused: off air, service OFF, direct input, no backup, switch running', async () => {
    await assert.rejects(fake({}, false).restartService('F001', 'main'), /Not ON AIR/);
    await assert.rejects(fake({ enabled: false }).restartService('F001', 'main'), /OFF/);
    await assert.rejects(fake({ input: { mode: 'ZMQ', uri: '' } }).restartService('F001', 'main'), /Direct input/);
    await assert.rejects(fake({ input: { mode: 'VLC', uri: 'http://main', backupUri: '' } }).restartService('F001', 'backup'), /No backup/);
    const st = fake(); st._switchLocks.set('switch:F001', true);
    await assert.rejects(st.restartService('F001', 'main'), /already running/);
    await assert.rejects(fake().restartService('XXXX', 'main'), /not found/);
  });
});
