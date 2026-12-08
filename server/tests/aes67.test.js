// AES67 source (input.mode 'AES67'): RTP multicast received by odr-audioenc through --gst-pipeline.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAudioEncCommand, buildProbeCommand, parseAes67Uri, inputModeFor } from '../src/odr/commandBuilder.js';
import { validateService } from '../src/odr/validate.js';

const URI = 'aes67://239.69.1.2:5004?format=L24&rate=48000&channels=2&iface=eth0';
const svc = (input = {}) => ({
  id: 'e001',
  identity: { pi: 'E001', ps8: 'AES', serviceIdHex: '0xE001' },
  input: { mode: 'AES67', uri: URI, backupUri: 'http://example.com/live', ...input },
  audio: { channels: 2, sampleRateHz: 48000, gainDb: 0 },
  dab: { bitrateKbps: 96, protectionLevel: 3, padSize: 58 },
  network: { ediOutputTcp: { port: 9001 } },
  pad: { fifoName: 'E001' },
  watchdog: { silenceThresholdSec: 20 },
});
const PIPE = '--gst-pipeline=udpsrc address=239.69.1.2 port=5004 multicast-iface=eth0'
  + ' ! application/x-rtp,media=audio,clock-rate=48000,encoding-name=L24,channels=2 ! rtpjitterbuffer ! rtpL24depay ! audioconvert ! audioresample';

describe('AES67 source', () => {
  it('parses the source, defaults: port 5004, L24, 48000 Hz, 2 channels', () => {
    assert.deepEqual(parseAes67Uri('aes67://239.1.2.3'), { address: '239.1.2.3', port: 5004, format: 'L24', rate: 48000, channels: 2, iface: '' });
    assert.equal(parseAes67Uri('aes67://239.1.2.3:5006?format=l16&rate=44100&channels=1').format, 'L16');
  });

  it('refuses non-multicast addresses and anything that could reach the pipeline', () => {
    for (const u of ['aes67://10.0.0.1:5004', 'aes67://240.0.0.1', 'aes67://239.1.2.3:70000', 'aes67://239.1.2.3 ! filesrc location=/etc/passwd',
      'aes67://239.1.2.3?iface=eth0 ! fakesrc', 'aes67://239.1.2.3?format=L20', 'aes67://239.1.2.3?rate=8000', 'aes67://239.1.2.3?channels=8',
      'udp://239.1.2.3:5004', 'http://239.1.2.3/']) {
      assert.equal(parseAes67Uri(u), null, u);
    }
  });

  it('odr-audioenc: --gst-pipeline instead of -G / -v, no -D, silence threshold as a sound card', () => {
    const { args } = buildAudioEncCommand({ svc: svc(), activeUri: URI, mtaPath: '/r/E001.mta' });
    assert.equal(args[1], PIPE);
    assert.ok(!args.includes('-G') && !args.includes('-v') && !args.includes('-D') && !args.includes('-C'));
    assert.equal(args[args.indexOf('-s') + 1], '20');
    assert.equal(args[args.indexOf('-r') + 1], '48000');
  });

  it('backup web stream: GStreamer by default, the backup player when set', () => {
    const s = svc();
    assert.equal(inputModeFor(s, s.input.backupUri), 'GSTREAMER');
    const { args } = buildAudioEncCommand({ svc: s, activeUri: s.input.backupUri, mtaPath: '/r/E001.mta' });
    assert.deepEqual(args.slice(1, 3), ['-G', 'http://example.com/live']);
    assert.equal(inputModeFor(svc({ backupMode: 'VLC' }), 'http://example.com/live'), 'VLC');
  });

  it('audio probe reads the AES67 stream', () => {
    assert.equal(buildProbeCommand(URI, 'AES67').args[0], PIPE);
  });

  it('validateService: valid source accepted, invalid source / non-web backup refused', () => {
    assert.deepEqual(validateService(svc(), [96]).errors, []);
    assert.match(validateService(svc({ uri: 'aes67://192.168.1.2:5004' }), [96]).errors.join(' '), /AES67/);
    assert.match(validateService(svc({ backupUri: 'aes67://239.1.1.1' }), [96]).errors.join(' '), /backup must be a web stream/);
  });
});
