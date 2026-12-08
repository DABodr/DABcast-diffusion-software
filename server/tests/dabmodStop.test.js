import test from 'node:test';
import assert from 'node:assert/strict';
import { DABMOD_STOP } from '../src/appState.js';

// SIGTERM killed odr-dabmod at once and left the HackRF transmitting (TX LED on after Stop):
// SIGINT runs its clean shutdown, which closes the SDR.
test('odr-dabmod is stopped with SIGINT, SIGKILL only after a few seconds', () => {
  assert.equal(DABMOD_STOP.signal, 'SIGINT');
  assert.ok(DABMOD_STOP.timeoutMs >= 3000);
});
