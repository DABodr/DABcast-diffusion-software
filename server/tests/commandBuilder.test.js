import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildPadEncCommand, buildAudioEncCommand, buildDabMuxCommand, buildDabModConfig, buildHackrfTransferCommand, buildProbeCommand } from '../src/odr/commandBuilder.js';

const makeSvc = (overrides = {}) => ({
  id: 'test1',
  identity: { pi: 'F408', ps8: 'TEST', ps16: 'TESTRADIO', pty: 10, languageHex: '0x0F' },
  dab: { bitrateKbps: 88, protectionLevel: 3 },
  input: { mode: 'VLC', uri: 'http://stream.example.com:8000/live', encoderBufferMs: 200 },
  audio: { channels: 2, sampleRateHz: 48000, gainDb: 0, codec: 'HE-AAC v1 (SBR)', codecArgs: ['--sbr'] },
  pad: { fifoName: 'TEST1', dlsFile: 'TEST1.dls', slideDir: 'slide' },
  network: { ediOutputTcp: { host: '127.0.0.1', port: 9001 } },
  ...overrides
});

describe('buildPadEncCommand', () => {
  it('does not include -e flag (preserve logo.jpg)', () => {
    const cmd = buildPadEncCommand(makeSvc(), '/data/mot/TEST1/slide', '/data/runtime/TEST1.dls');
    assert.ok(!cmd.args.includes('-e'));
  });

  it('includes -s 1 (1 sec between slides)', () => {
    const cmd = buildPadEncCommand(makeSvc(), '/data/mot/TEST1/slide', '/data/runtime/TEST1.dls');
    const idx = cmd.args.indexOf('-s');
    assert.ok(idx >= 0);
    assert.equal(cmd.args[idx + 1], '1');
  });

  it('uses slide directory', () => {
    const cmd = buildPadEncCommand(makeSvc(), '/data/mot/TEST1/slide', '/data/runtime/TEST1.dls');
    const idx = cmd.args.indexOf('-d');
    assert.equal(cmd.args[idx + 1], '/data/mot/TEST1/slide');
  });

  it('uses absolute DLS runtime path when provided', () => {
    const cmd = buildPadEncCommand(makeSvc(), '/data/mot/TEST1/slide', '/data/runtime/F124.dls');
    const idx = cmd.args.indexOf('-t');
    assert.ok(idx >= 0);
    assert.equal(cmd.args[idx + 1], '/data/runtime/F124.dls');
  });
});

describe('buildAudioEncCommand', () => {
  it('uses -p 58 (PAD size)', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc(), activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    const idx = cmd.args.indexOf('-p');
    assert.ok(idx >= 0);
    assert.equal(cmd.args[idx + 1], '58');
  });

  it('uses speex-resampler for VLC mode (non-HTTP source)', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc(), activeUri: 'alsa://hw:0,0', mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('--audio-resampler=speex-resampler'));
  });

  it('does NOT include speex-resampler for GStreamer mode', () => {
    const svc = makeSvc({ input: { mode: 'GST', uri: 'http://stream.example.com:8000/live' } });
    const cmd = buildAudioEncCommand({ svc, activeUri: svc.input.uri, mtaPath: '/tmp/F408.mta' });
    assert.ok(!cmd.args.includes('--audio-resampler=speex-resampler'));
    assert.ok(!cmd.args.includes('-L'));
    assert.ok(!cmd.args.includes('-C'));
  });

  it('includes -C (buffer) for VLC mode (non-HTTP source)', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc(), activeUri: 'alsa://hw:0,0', mtaPath: '/tmp/F408.mta' });
    const idx = cmd.args.indexOf('-C');
    assert.ok(idx >= 0);
    assert.equal(cmd.args[idx + 1], '200');
  });

  it('uses -s 180 (silence timeout)', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc(), activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    const idx = cmd.args.indexOf('-s');
    assert.ok(idx >= 0);
    assert.equal(cmd.args[idx + 1], '180');
  });

  it('uses -G for GStreamer mode', () => {
    const svc = makeSvc({ input: { mode: 'GST', uri: 'http://stream.example.com:8000/live' } });
    const cmd = buildAudioEncCommand({ svc, activeUri: svc.input.uri, mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('-G'));
    assert.ok(!cmd.args.includes('-v'));
  });

  it('uses -v for VLC mode even with HTTP source', () => {
    const svc = makeSvc({ input: { mode: 'VLC', uri: 'http://stream.example.com:8000/live' } });
    const cmd = buildAudioEncCommand({ svc, activeUri: svc.input.uri, mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('-v'));
    assert.ok(!cmd.args.includes('-G'));
  });

  it('does NOT include -D for HTTP streams', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc(), activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    assert.ok(!cmd.args.includes('-D'));
  });

  it('includes -D for non-HTTP sources', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc(), activeUri: '/dev/audio0', mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('-D'));
  });

  it('includes -D for an HTTP stream in VLC mode when driftComp is on', () => {
    const svc = makeSvc({ input: { mode: 'VLC', uri: 'http://stream.example.com:8000/live', encoderBufferMs: 200, driftComp: true } });
    const cmd = buildAudioEncCommand({ svc, activeUri: svc.input.uri, mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('-D'));
    assert.equal(cmd.args.filter((a) => a === '-D').length, 1);
  });

  it('includes -D once in GStreamer mode when driftComp is on, after -G <uri>', () => {
    const uri = 'http://stream.example.com:8000/live';
    const cmd = buildAudioEncCommand({ svc: makeSvc({ input: { mode: 'GSTREAMER', uri, driftComp: true } }), activeUri: uri, mtaPath: '/rt/T.mta' });
    assert.equal(cmd.args.filter((a) => a === '-D').length, 1);
    assert.ok(cmd.args.indexOf('-D') > cmd.args.indexOf(uri));
    assert.ok(!cmd.args.includes('-L') && !cmd.args.includes('-C') && !cmd.args.includes('-v'));
  });

  it('never includes -D in GStreamer mode with driftComp off (command unchanged)', () => {
    const svc = makeSvc({ input: { mode: 'GSTREAMER', uri: 'http://stream.example.com:8000/live' } });
    const cmd = buildAudioEncCommand({ svc, activeUri: svc.input.uri, mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('-G'));
    assert.ok(!cmd.args.includes('-D'));
  });

  it('includes -l (level indicator)', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc(), activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('-l'));
  });

  it('HE-AAC v1 passes --sbr only', () => {
    const svc = makeSvc({ audio: { channels: 2, sampleRateHz: 48000, gainDb: 0, codec: 'HE-AAC v1 (SBR)', codecArgs: ['--sbr'] } });
    const cmd = buildAudioEncCommand({ svc, activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('--sbr'));
    assert.ok(!cmd.args.includes('--ps'));
  });

  it('HE-AAC v2 passes --ps only (not --sbr)', () => {
    const svc = makeSvc({ audio: { channels: 2, sampleRateHz: 48000, gainDb: 0, codec: 'HE-AAC v2 (PS)', codecArgs: ['--ps'] } });
    const cmd = buildAudioEncCommand({ svc, activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    assert.ok(cmd.args.includes('--ps'));
    assert.ok(!cmd.args.includes('--sbr'));
  });

  it('AAC-LC passes no codec flags', () => {
    const svc = makeSvc({ audio: { channels: 2, sampleRateHz: 48000, gainDb: 0, codec: 'AAC-LC', codecArgs: [] } });
    const cmd = buildAudioEncCommand({ svc, activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    assert.ok(!cmd.args.includes('--sbr'));
    assert.ok(!cmd.args.includes('--ps'));
  });

  it('uses configurable PAD size', () => {
    const svc = makeSvc({ dab: { bitrateKbps: 88, protectionLevel: 3, padSize: 82 } });
    const cmd = buildAudioEncCommand({ svc, activeUri: 'http://stream.example.com:8000/live', mtaPath: '/tmp/F408.mta' });
    const idx = cmd.args.indexOf('-p');
    assert.equal(cmd.args[idx + 1], '82');
  });

  it('uses activeUri (backup) not svc.input.uri (main) when failover', () => {
    const svc = makeSvc();
    const backupUri = 'http://backup.example.com:9000/fallback';
    const cmd = buildAudioEncCommand({ svc, activeUri: backupUri, mtaPath: '/tmp/test.mta' });
    // The args must contain the BACKUP uri, not the main one
    assert.ok(cmd.args.includes(backupUri), 'args must contain backup URI');
    assert.ok(!cmd.args.includes(svc.input.uri), 'args must NOT contain main URI');
  });
});

describe('buildDabMuxCommand', () => {
  it('uses -e flag with mux path', () => {
    const cmd = buildDabMuxCommand('/tmp/current.mux');
    assert.deepEqual(cmd.args, ['-e', '/tmp/current.mux']);
  });
});

describe('buildDabModConfig', () => {
  it('generates valid INI with all parameters', () => {
    const config = buildDabModConfig({
      source: 'tcp://localhost:13000',
      maxFramesQueued: 580,
      gainmode: 2,
      digitalGain: 1,
      rate: 4096000,
      filtertapsPath: '/data/runtime/filtertaps.txt',
      fifoPath: '/data/runtime/ofdm.fifo'
    });
    assert.ok(config.includes('transport=edi'));
    assert.ok(config.includes('source=tcp://localhost:13000'));
    assert.ok(config.includes('max_frames_queued=580'));
    assert.ok(config.includes('gainmode=2'));
    assert.ok(config.includes('digital_gain=1'));
    assert.ok(config.includes('rate=4096000'));
    assert.ok(config.includes('filtertapsfile=/data/runtime/filtertaps.txt'));
    assert.ok(config.includes('format=s8'));
    assert.ok(config.includes('filename=/data/runtime/ofdm.fifo'));
    assert.ok(config.includes('output=file') && !config.includes('soapy'), 'no soapy option = the previous file output, unchanged');
  });
  it('SoapySDR output: odr-dabmod drives the SDR itself (HackRF values)', () => {
    const config = buildDabModConfig({
      source: 'tcp://localhost:13090', maxFramesQueued: 580, gainmode: 2, digitalGain: 1, rate: 2048000,
      filtertapsPath: '/data/runtime/filtertaps.txt', fifoPath: '/data/runtime/ofdm.fifo',
      soapy: { device: 'driver=hackrf', masterClockRate: 0, txGain: 61, freqHz: 188928000, bandwidth: 1750000 },
    });
    assert.match(config, /\[output\]\noutput=soapysdr\n\n\[soapyoutput\]\ndevice=driver=hackrf\nmaster_clock_rate=0\ntxgain=61\nfrequency=188928000\nbandwidth=1750000\n$/);
    assert.ok(!config.includes('ofdm.fifo') && !config.includes('fileoutput'), 'no FIFO');
    assert.ok(config.includes('source=tcp://localhost:13090') && config.includes('rate=2048000'));
  });
  it('SoapySDR output: bandwidth / antenna written only when set', () => {
    const base = { source: 'tcp://localhost:13091', maxFramesQueued: 580, gainmode: 2, digitalGain: 1, rate: 2048000, filtertapsPath: '/t', fifoPath: '/f' };
    const lime = buildDabModConfig({ ...base, soapy: { device: 'driver=lime', masterClockRate: 32768000, txGain: 40, freqHz: 188928000, bandwidth: 0, txAntenna: 'BAND1' } });
    assert.match(lime, /device=driver=lime\nmaster_clock_rate=32768000\ntxgain=40\nfrequency=188928000\ntx_antenna=BAND1\n$/);
    assert.doesNotMatch(lime, /bandwidth/);
  });
});

describe('buildHackrfTransferCommand', () => {
  it('builds correct command with all args', () => {
    const cmd = buildHackrfTransferCommand({
      fifoPath: '/data/runtime/ofdm.fifo',
      freqHz: 188928000,
      txGain: 47,
      rate: 4096000
    });
    assert.equal(cmd.bin, 'hackrf_transfer');
    assert.deepEqual(cmd.args, [
      '-t', '/data/runtime/ofdm.fifo',
      '-f', '188928000',
      '-x', '47',
      '-a', '1',
      '-s', '4096000',
      '-b', '1750000'
    ]);
  });
});

describe('buildAudioEncCommand — sound card (ALSA)', () => {
  it('reads the ALSA device with -d and -D, without the VLC / GStreamer options', () => {
    const svc = makeSvc({ input: { mode: 'ALSA', uri: 'plughw:CARD=Device,DEV=0', encoderBufferMs: 200 } });
    const { args } = buildAudioEncCommand({ svc, activeUri: svc.input.uri, mtaPath: '/tmp/x.mta' });
    const i = args.indexOf('-d');
    assert.deepEqual(args.slice(i, i + 3), ['-d', 'plughw:CARD=Device,DEV=0', '-D']);
    for (const f of ['-v', '-G', '-L', '-C']) assert.ok(!args.includes(f), `${f} must not be passed`);
    assert.ok(args.includes('-o') && args.includes('-P'));
  });
  it('leaves the other modes unchanged', () => {
    const svc = makeSvc();
    const { args } = buildAudioEncCommand({ svc, activeUri: svc.input.uri, mtaPath: '/tmp/x.mta' });
    assert.ok(args.includes('-v') && !args.includes('-d'));
  });
});

describe('buildAudioEncCommand — backup player and sound card silence', () => {
  const alsa = (extra = {}) => makeSvc({ input: { mode: 'ALSA', uri: 'plughw:CARD=Device,DEV=0', backupUri: 'https://radio.example/live', ...extra }, watchdog: { silenceThresholdSec: 30 } });
  const run = (svc, uri) => buildAudioEncCommand({ svc, activeUri: uri, mtaPath: '/tmp/x.mta' }).args;
  it('sound card main: -d and -s = silence threshold (30 s)', () => {
    const a = run(alsa(), 'plughw:CARD=Device,DEV=0');
    assert.ok(a.includes('-d'));
    assert.equal(a[a.indexOf('-s') + 1], '30');
  });
  it('its web backup goes through GStreamer by default (never -d), with the 180 s silence timeout', () => {
    const a = run(alsa(), 'https://radio.example/live');
    assert.ok(a.includes('-G') && !a.includes('-d') && !a.includes('-D'));
    assert.equal(a[a.indexOf('-s') + 1], '180');
  });
  it('backup player VLC when chosen', () => {
    const a = run(alsa({ backupMode: 'VLC' }), 'https://radio.example/live');
    assert.ok(a.includes('-v') && !a.includes('-G'));
  });
  it('a stream service: backup player of its own, main unchanged; no backupMode = same as main', () => {
    const svc = makeSvc({ input: { mode: 'GSTREAMER', uri: 'http://a/live', backupUri: 'http://b/live', backupMode: 'VLC' } });
    assert.ok(run(svc, 'http://a/live').includes('-G'));
    assert.ok(run(svc, 'http://b/live').includes('-v'));
    const same = makeSvc({ input: { mode: 'GSTREAMER', uri: 'http://a/live', backupUri: 'http://b/live' } });
    assert.ok(run(same, 'http://b/live').includes('-G'));
  });
  it('silence threshold below 5 s is raised to 5 s', () => {
    const svc = alsa(); svc.watchdog.silenceThresholdSec = 1;
    const a = run(svc, 'plughw:CARD=Device,DEV=0');
    assert.equal(a[a.indexOf('-s') + 1], '5');
  });
});

describe('buildProbeCommand — sound card', () => {
  it('probes a sound card main source with -d', () => {
    const { args } = buildProbeCommand('plughw:CARD=Device,DEV=0', 'ALSA');
    assert.deepEqual(args.slice(0, 2), ['-d', 'plughw:CARD=Device,DEV=0']);
  });
  it('streams unchanged', () => {
    assert.deepEqual(buildProbeCommand('http://a/live', 'GSTREAMER').args.slice(0, 2), ['-G', 'http://a/live']);
  });
});

describe('HLS (.m3u8) streams: ffmpeg → odr-audioenc', () => {
  const hls = 'https://live.example.com/hls/radio/02.m3u8?tok=a;b';
  it('runs ffmpeg piped into odr-audioenc (-i - -f raw), URL as an argument only', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc({ input: { mode: 'GSTREAMER', uri: hls } }), activeUri: hls, mtaPath: '/rt/T.mta' });
    assert.equal(cmd.bin, '/bin/sh');
    assert.equal(cmd.args[0], '-c');
    assert.ok(!cmd.args[1].includes(hls), 'URL never in the script text');
    assert.ok(cmd.args[1].includes('ffmpeg') && cmd.args[1].includes('-re') && cmd.args[1].includes('| odr-audioenc "$@"'));
    assert.match(cmd.args[1], /-probesize 100000 -i "\$url"/, 'small probe, before the input');
    assert.deepEqual(cmd.args.slice(2, 6), ['odr-audioenc-hls', hls, '2', '48000']);
    const enc = cmd.args.slice(6);
    assert.deepEqual(enc.slice(0, 4), ['-i', '-', '-f', 'raw']);
    assert.ok(!enc.includes('-G') && !enc.includes('-v') && !enc.includes(hls));
    assert.ok(enc.includes('-o') && enc.includes('tcp://localhost:9001') && enc.includes('-P'));
  });
  it('VLC mode: no VLC options (-L / -C / -D) on the ffmpeg path', () => {
    const cmd = buildAudioEncCommand({ svc: makeSvc({ input: { mode: 'VLC', uri: hls, driftComp: true } }), activeUri: hls, mtaPath: '/rt/T.mta' });
    assert.equal(cmd.bin, '/bin/sh');
    for (const f of ['-L', '-C', '-D', '-v']) assert.ok(!cmd.args.slice(6).includes(f), f);
  });
  it('other URLs unchanged (m3u8 only in the query, plain streams)', () => {
    for (const uri of ['http://stream.example.com:8000/live', 'https://x.example.com/play?f=list.m3u8', 'https://x.example.com/a.mp3']) {
      const cmd = buildAudioEncCommand({ svc: makeSvc({ input: { mode: 'GSTREAMER', uri } }), activeUri: uri, mtaPath: '/rt/T.mta' });
      assert.equal(cmd.bin, 'odr-audioenc');
      assert.deepEqual(cmd.args.slice(cmd.args.indexOf('-G'), cmd.args.indexOf('-G') + 2), ['-G', uri]);
    }
  });
  it('the audio probe reads an HLS main stream through ffmpeg too (mono)', () => {
    const cmd = buildProbeCommand(hls, 'GSTREAMER');
    assert.equal(cmd.bin, '/bin/sh');
    assert.deepEqual(cmd.args.slice(2, 6), ['odr-audioenc-hls', hls, '1', '48000']);
    assert.ok(cmd.args.includes('tcp://localhost:9099') && cmd.args.includes('-s'));
    assert.equal(buildProbeCommand('http://s.example.com/live', 'GSTREAMER').bin, 'odr-audioenc');
  });
});
