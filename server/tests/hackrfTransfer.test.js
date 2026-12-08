import test from 'node:test';
import assert from 'node:assert/strict';
import { sdrUsesHackrfTransfer, hackrfTransferGain } from '../src/appState.js';

test('a HackRF sdr output goes through hackrf_transfer, other devices keep SoapySDR', () => {
  assert.equal(sdrUsesHackrfTransfer({ type: 'sdr', device: 'hackrf', deviceArgs: '' }), true);
  assert.equal(sdrUsesHackrfTransfer({ type: 'sdr', device: 'hackrf', deviceArgs: 'serial=1234' }), false);
  assert.equal(sdrUsesHackrfTransfer({ type: 'sdr', device: 'lime' }), false);
  assert.equal(sdrUsesHackrfTransfer({ type: 'hackrf' }), false);   // legacy output: already hackrf_transfer
  assert.equal(sdrUsesHackrfTransfer(undefined), false);
});

test('SoapySDR HackRF gain 0-61 → hackrf_transfer -x 0-47 (amplifier on)', () => {
  assert.equal(hackrfTransferGain(61), 47);
  assert.equal(hackrfTransferGain(40), 26);
  assert.equal(hackrfTransferGain(10), 0);
  assert.equal(hackrfTransferGain(70), 47);
  assert.equal(hackrfTransferGain(undefined), 47);
});
