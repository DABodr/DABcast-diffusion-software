import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateService, normalizePi } from '../src/odr/validate.js';
import { ALLOWED_BITRATES_KBPS } from '../src/defaults.js';

describe('normalizePi', () => {
  it('normalizes bare hex', () => assert.equal(normalizePi('f408'), '0xF408'));
  it('normalizes 0x prefix', () => assert.equal(normalizePi('0xf408'), '0xF408'));
  it('rejects 3-char hex', () => assert.equal(normalizePi('F40'), null));
  it('rejects 5-char hex', () => assert.equal(normalizePi('F4080'), null));
  it('rejects non-hex', () => assert.equal(normalizePi('ZZZZ'), null));
  it('rejects empty', () => assert.equal(normalizePi(''), null));
});

describe('validateService', () => {
  const validSvc = {
    identity: { pi: 'F408', ps8: 'TEST', ps16: 'TESTRADIO' },
    dab: { bitrateKbps: 88, protectionLevel: 3 },
    network: { ediOutputTcp: { port: 9001 } }
  };

  it('accepts valid service', () => {
    const { errors } = validateService(validSvc, ALLOWED_BITRATES_KBPS);
    assert.equal(errors.length, 0);
  });

  it('rejects invalid PI', () => {
    const { errors } = validateService({ ...validSvc, identity: { ...validSvc.identity, pi: 'ZZ' } }, ALLOWED_BITRATES_KBPS);
    assert.ok(errors.some((e) => e.includes('PI')));
  });

  it('rejects a ZMQ buffer of 0 (silent radio); absent or ≥ 1 accepted', () => {
    const v = (input) => validateService({ ...validSvc, input }, ALLOWED_BITRATES_KBPS).errors;
    assert.ok(v({ zmqBuffer: 0, zmqPrebuffering: 0 }).some((e) => e.includes('ZMQ buffer')));
    assert.ok(v({ zmqBuffer: '0' }).some((e) => e.includes('ZMQ buffer')));
    assert.ok(v({ zmqBuffer: 'abc' }).some((e) => e.includes('ZMQ buffer')));
    assert.equal(v({ zmqBuffer: 80, zmqPrebuffering: 40 }).length, 0);
    assert.equal(v({ zmqBuffer: 1, zmqPrebuffering: 0 }).length, 0);
    assert.equal(v({}).length, 0);
  });

  it('rejects PS8 > 8 chars', () => {
    const { errors } = validateService({ ...validSvc, identity: { ...validSvc.identity, ps8: 'TOOLONGPS' } }, ALLOWED_BITRATES_KBPS);
    assert.ok(errors.some((e) => e.includes('PS8')));
  });

  it('rejects invalid bitrate (e.g. 12)', () => {
    const { errors } = validateService({ ...validSvc, dab: { bitrateKbps: 12 } }, ALLOWED_BITRATES_KBPS);
    assert.ok(errors.some((e) => e.includes('Bitrate')));
  });

  it('accepts the low bitrates 8, 16 and 24 in EEP-A (issue #88)', () => {
    for (const bitrateKbps of [8, 16, 24]) {
      const { errors } = validateService({ ...validSvc, dab: { bitrateKbps, eepMode: 'A' } }, ALLOWED_BITRATES_KBPS);
      assert.deepEqual(errors.filter((e) => /bitrate|EEP/i.test(e)), [], `${bitrateKbps} kbps`);
    }
  });

  it('refuses 8 kbps HE-AAC v1 stereo (undecodable), accepts HE-AAC v2, mono, 16 kbps and direct inputs', () => {
    const v1 = (bitrateKbps, channels, mode = 'GSTREAMER', codec = 'HE-AAC v1 (SBR)') => validateService({ ...validSvc,
      input: { ...validSvc.input, mode }, dab: { bitrateKbps, eepMode: 'A' }, audio: { codec, channels } }, ALLOWED_BITRATES_KBPS).errors;
    assert.ok(v1(8, 2).some((e) => e.includes('HE-AAC v1')));
    assert.ok(v1(8, undefined, 'VLC', '').some((e) => e.includes('HE-AAC v1')));    // no codec saved = HE-AAC v1, stereo
    assert.ok(!v1(8, 2, 'GSTREAMER', 'HE-AAC v2 (PS)').some((e) => e.includes('HE-AAC v1')));
    assert.ok(!v1(8, 1).some((e) => e.includes('HE-AAC v1')));
    assert.ok(!v1(16, 2).some((e) => e.includes('HE-AAC v1')));
    assert.ok(!v1(8, 2, 'ZMQ').some((e) => e.includes('HE-AAC v1')));
  });

  it('refuses EEP-B below / outside multiples of 32 kbps, accepts it at 32 and 64', () => {
    for (const bitrateKbps of [8, 16, 24, 40]) {
      const { errors } = validateService({ ...validSvc, dab: { bitrateKbps, eepMode: 'B' } }, ALLOWED_BITRATES_KBPS);
      assert.ok(errors.some((e) => e.includes('EEP-B')), `${bitrateKbps} kbps EEP-B`);
    }
    for (const bitrateKbps of [32, 64]) {
      const { errors } = validateService({ ...validSvc, dab: { bitrateKbps, eepMode: 'B' } }, ALLOWED_BITRATES_KBPS);
      assert.ok(!errors.some((e) => e.includes('EEP-B')), `${bitrateKbps} kbps EEP-B`);
    }
  });

  it('accepts new high bitrate 384', () => {
    const { errors } = validateService({ ...validSvc, dab: { bitrateKbps: 384 } }, ALLOWED_BITRATES_KBPS);
    assert.ok(!errors.some((e) => e.includes('Bitrate')));
  });

  it('accepts PS8 subset of PS16 (RVM / Radio Val Meuse)', () => {
    const svc = { ...validSvc, identity: { ...validSvc.identity, ps8: 'RVM', ps16: 'Radio Val Meuse' } };
    const { errors } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(!errors.some((e) => e.includes('PS16')));
  });

  it('rejects PS8 not subset of PS16 (RVM / Radio Meuse)', () => {
    const svc = { ...validSvc, identity: { ...validSvc.identity, ps8: 'RVM', ps16: 'Radio Meuse' } };
    const { errors } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(errors.some((e) => e.includes('PS16')));
  });

  it('accepts PS8 with spaces (R V M / Radio Val Meuse)', () => {
    const svc = { ...validSvc, identity: { ...validSvc.identity, ps8: 'R V M', ps16: 'Radio Val Meuse' } };
    const { errors } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(!errors.some((e) => e.includes('PS16')));
  });

  it('applies the odr-dabmux rule: spaces and upper / lower case count (CR Xmas / CroonerRadioXmas)', () => {
    const errs = (ps8, ps16) => validateService({ ...validSvc, identity: { ...validSvc.identity, ps8, ps16 } }, ALLOWED_BITRATES_KBPS).errors
      .filter((e) => e.includes('PS16 must contain'));
    assert.equal(errs('CR Xmas', 'CroonerRadioXmas').length, 1, 'space of PS8 missing in PS16 (odr-dabmux stopped the mux)');
    assert.equal(errs('CROONER', 'Crooner Radio').length, 1, 'case differs');
    assert.equal(errs('CRXmas', 'CroonerRadioXmas').length, 0);
    assert.equal(errs('CR Xmas', 'Crooner Radio Xmas').length, 0);
    assert.equal(errs('CROONER', 'CROONER RADIO').length, 0);
  });

  it('skips PS8/PS16 check when PS16 is empty', () => {
    const svc = { ...validSvc, identity: { ...validSvc.identity, ps8: 'RVM', ps16: '' } };
    const { errors } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(!errors.some((e) => e.includes('PS16')));
  });

  it('rejects HE-AAC v2 (PS) with mono channels', () => {
    const svc = { ...validSvc, audio: { codec: 'HE-AAC v2 (PS)', channels: 1 } };
    const { errors } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(errors.some((e) => e.includes('PS') && e.includes('stereo')));
  });

  it('accepts HE-AAC v2 (PS) with stereo channels', () => {
    const svc = { ...validSvc, audio: { codec: 'HE-AAC v2 (PS)', channels: 2 } };
    const { errors } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(!errors.some((e) => e.includes('PS')));
  });

  it('accepts HE-AAC v1 (SBR) with mono channels', () => {
    const svc = { ...validSvc, audio: { codec: 'HE-AAC v1 (SBR)', channels: 1 } };
    const { errors } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(!errors.some((e) => e.includes('PS')));
  });

  it('warns when using VLC mode with HTTP stream', () => {
    const svc = { ...validSvc, input: { mode: 'VLC', uri: 'http://stream.example.com/audio.mp3' } };
    const { errors, warnings } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.equal(errors.length, 0);
    assert.ok(warnings?.length > 0);
    assert.ok(warnings.some((w) => w.includes('GStreamer')));
  });

  it('does not warn when using GST mode with HTTP stream', () => {
    const svc = { ...validSvc, input: { mode: 'GST', uri: 'http://stream.example.com/audio.mp3' } };
    const { warnings } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(!warnings?.length || !warnings.some((w) => w.includes('GStreamer')));
  });

  it('does not warn when using VLC mode with non-HTTP source', () => {
    const svc = { ...validSvc, input: { mode: 'VLC', uri: 'alsa://hw:0,0' } };
    const { warnings } = validateService(svc, ALLOWED_BITRATES_KBPS);
    assert.ok(!warnings?.length || !warnings.some((w) => w.includes('GStreamer')));
  });
});

describe('validateService — sound card (ALSA)', () => {
  const svc = (uri) => ({ identity: { pi: 'F408', ps8: 'TEST', ps16: 'TESTRADIO' }, dab: { bitrateKbps: 88, protectionLevel: 3 }, network: { ediOutputTcp: { port: 9001 } }, input: { mode: 'ALSA', uri } });
  it('accepts plughw / named / default devices', () => {
    for (const u of ['plughw:1,0', 'plughw:CARD=Device,DEV=0', 'default', 'dsnoop:CARD=USB']) assert.deepEqual(validateService(svc(u), ALLOWED_BITRATES_KBPS).errors, [], u);
  });
  it('warns on hw: (no sample-rate conversion)', () => {
    const { errors, warnings } = validateService(svc('hw:1,0'), ALLOWED_BITRATES_KBPS);
    assert.deepEqual(errors, []);
    assert.ok(warnings.some((w) => w.includes('plughw')));
  });
  it('refuses an empty device, a URL or anything with spaces', () => {
    for (const u of ['', 'http://x/y', 'plughw:1,0 -o x', null]) assert.equal(validateService(svc(u), ALLOWED_BITRATES_KBPS).errors.length, 1, String(u));
  });
});
