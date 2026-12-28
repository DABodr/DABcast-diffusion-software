function isHttpStream(uri) {
  return /^https?:\/\//i.test(uri || '');
}

// HLS web stream (http(s) URL whose path ends in .m3u8). GStreamer's hlsdemux and VLC stop after ~15 s on
// some playlists (KTO Radio: '#EXT-X-KEY:METHOD=NONE' before each segment → every playlist reload fails).
// ffmpeg reads it and pipes raw PCM at real-time pace (-re) to odr-audioenc (-i - -f raw), in one /bin/sh:
// a single process group (stop / crash detection unchanged), its cmdline holds 'odr-audioenc' (orphan
// cleanup). The URL is passed as an argument ($1), never inserted into the script text.
export function isHlsStream(uri) {
  if (!isHttpStream(uri)) return false;
  try { return /\.m3u8$/i.test(new URL(uri).pathname); } catch { return false; }
}
// -probesize: a segment may hold a data track ffmpeg cannot identify (Apple ID3 timestamps, streamABC): with the
// default 5 MB it kept reading for minutes before the first audio. 100 kB is enough for the audio track.
export const HLS_PROBE_BYTES = 100000;
const HLS_SCRIPT = 'url="$1"; ch="$2"; rate="$3"; shift 3; '
  + 'ffmpeg -nostdin -hide_banner -loglevel error -re -probesize ' + HLS_PROBE_BYTES
  + ' -i "$url" -vn -ac "$ch" -ar "$rate" -f s16le - | odr-audioenc "$@"';
const hlsCommand = (uri, args, channels, rate) => ({
  bin: '/bin/sh',
  args: ['-c', HLS_SCRIPT, 'odr-audioenc-hls', uri, String(channels), String(rate), '-i', '-', '-f', 'raw', ...args],
});

// odr-padenc command builder
// dlsPath should be absolute path to DLS file (e.g., data/runtime/F124.dls)
export function buildPadEncCommand(svc, motDirAbs, dlsPath) {
  return {
    bin: 'odr-padenc',
    args: [
      '-d', motDirAbs || svc.pad.slideDir,
      '-o', svc.pad.fifoName,
      '-t', dlsPath || svc.pad.dlsFile,  // Use absolute dlsPath if provided
      '-s', '1'                          // 1 sec between slides
    ]
  };
}

// AES67 source (input.mode 'AES67'): input.uri = aes67://<multicast IPv4>:<port>?format=L24|L16&rate=<Hz>&channels=1|2[&iface=<nic>]
// (port 5004, L24, 48000 Hz, 2 channels when absent). Strict parse: the values go into a GStreamer pipeline.
export const AES67_RATES = [44100, 48000, 96000];
export function parseAes67Uri(uri) {
  const m = /^aes67:\/\/((?:22[4-9]|23\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})(?::(\d{1,5}))?\/?(?:\?(.*))?$/i.exec(String(uri || '').trim());
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : 5004;
  if (port < 1 || port > 65535) return null;
  const q = new URLSearchParams(m[3] || '');
  const format = String(q.get('format') || 'L24').toUpperCase();
  const rate = Number(q.get('rate') || 48000);
  const channels = Number(q.get('channels') || 2);
  const iface = q.get('iface') || '';
  if (!['L24', 'L16'].includes(format) || !AES67_RATES.includes(rate) || ![1, 2].includes(channels)) return null;
  if (iface && !/^[A-Za-z0-9_.-]{1,15}$/.test(iface)) return null;
  return { address: m[1], port, format, rate, channels, iface };
}
// odr-audioenc --gst-pipeline: RTP multicast → jitter buffer → depayloader; odr-audioenc adds the caps
// filter of its own format and rate (audioconvert / audioresample adapt the stream to it).
export function aes67Pipeline(a) {
  return `udpsrc address=${a.address} port=${a.port}${a.iface ? ` multicast-iface=${a.iface}` : ''}`
    + ` ! application/x-rtp,media=audio,clock-rate=${a.rate},encoding-name=${a.format},channels=${a.channels}`
    + ` ! rtpjitterbuffer ! rtp${a.format}depay ! audioconvert ! audioresample`;
}
const aes67Arg = (uri) => {
  const a = parseAes67Uri(uri);
  if (!a) throw new Error(`Invalid AES67 source: ${uri}`);
  return `--gst-pipeline=${aes67Pipeline(a)}`;
};

// odr-audioenc command builder
// Player used for a URI of the service: the backup stream can have its own (input.backupMode:
// GSTREAMER / VLC; '' or missing = same as main). A sound card main source (ALSA) always needs a
// stream player for its backup: GStreamer when none is set.
export function inputModeFor(svc, uri) {
  const main = String(svc.input?.mode || '').toUpperCase();
  const onBackup = Boolean(svc.input?.backupUri) && uri === svc.input.backupUri && uri !== svc.input?.uri;
  if (!onBackup) return main;
  const b = String(svc.input?.backupMode || '').toUpperCase();
  if (b === 'GSTREAMER' || b === 'VLC') return b;
  return main === 'ALSA' || main === 'AES67' ? 'GSTREAMER' : main;
}
// Sound card: seconds of silence before odr-audioenc stops (then the watchdog restarts it, or switches
// to the backup stream) = the service's "Silence threshold", 30 s when not set, at least 5 s.
// Streams keep the fixed 180 s.
export const ALSA_SILENCE_DEFAULT_SEC = 30;
const alsaSilenceSec = (svc) => Math.max(5, Math.round(Number(svc.watchdog?.silenceThresholdSec ?? ALSA_SILENCE_DEFAULT_SEC)) || ALSA_SILENCE_DEFAULT_SEC);

// dropoutFifo (anti-dropout buffer, streamBuffer.js): the stream is read by ffmpeg in DABcast and its PCM comes
// through this FIFO at the real-time pace: odr-audioenc reads raw PCM (-i <fifo> -f raw), no player flag, no VLC
// options, no -w (the ICY title is written by the buffer when its audio goes on air). Absent = unchanged command.
export function buildAudioEncCommand({ svc, activeUri, mtaPath, dropoutFifo }) {
  if (dropoutFifo) {
    return { bin: 'odr-audioenc', args: [
      ...(svc.audio?.codecArgs || []),
      '-l',
      '-i', dropoutFifo, '-f', 'raw',
      '-c', String(svc.audio.channels ?? 2),
      '-p', String(svc.dab.padSize ?? 58),
      '-b', String(svc.dab.bitrateKbps),
      '-r', String(svc.audio.sampleRateHz ?? 48000),
      '-g', String(svc.audio.gainDb ?? 0),
      '-s', '180',
      '-o', `tcp://localhost:${svc.network.ediOutputTcp.port}`,
      '-P', svc.pad.fifoName
    ] };
  }
  const mode = inputModeFor(svc, activeUri);
  const isGst = mode.includes('GST');
  // Respect user choice: only use -G if explicitly set to GST mode
  const sourceFlag = isGst ? '-G' : '-v';
  const codecArgs = svc.audio?.codecArgs || [];

  const args = [];

  // 1. Codec flags (--sbr, --ps, etc.)
  args.push(...codecArgs);

  // 2. Level indicator
  args.push('-l');

  // 3. Input source
  // ALSA (local sound card, input.uri = device such as plughw:1,0): odr-audioenc reads it itself (-d);
  // -D always: a sound card clock never runs exactly at the DAB clock (else "input empty" underruns)
  // AES67 (RTP multicast): GStreamer pipeline (no -D: GStreamer input), silence timeout as a sound card
  const isAlsa = mode === 'ALSA';
  const isAes67 = mode === 'AES67';
  const isHls = !isAlsa && !isAes67 && isHlsStream(activeUri);   // input given by hlsCommand() (stdin)
  if (isAlsa) args.push('-d', activeUri, '-D');
  else if (isAes67) args.push(aes67Arg(activeUri));
  else if (!isHls) args.push(sourceFlag, activeUri);

  // 4. VLC-specific options (resampler + buffer + drift comp) - only for VLC mode
  if (!isAlsa && !isAes67 && !isHls && sourceFlag === '-v') {
    args.push(
      '-L', '--audio-resampler=speex-resampler',
      '-L', '--speex-resampler-quality=10',
      '-C', String(svc.input.encoderBufferMs ?? 200)
    );
    // Drift compensation for non-network sources (ALSA/file), or on HTTP when the service
    // opts in (input.driftComp: source whose clock runs slow/fast → periodic dabmux underruns)
    if (!isHttpStream(activeUri) || svc.input?.driftComp === true) {
      args.push('-D');
    }
  }
  // GStreamer: -D only when the service opts in (odr-audioenc 3.6.0 applies it to every input,
  // GStreamer included, although its help text says ALSA/VLC); off = command unchanged
  if (!isAlsa && !isAes67 && !isHls && isGst && svc.input?.driftComp === true) args.push('-D');

  // 5. Audio parameters
  args.push(
    '-c', String(svc.audio.channels ?? 2),
    '-p', String(svc.dab.padSize ?? 58),
    '-b', String(svc.dab.bitrateKbps),
    '-r', String(svc.audio.sampleRateHz ?? 48000),
    '-g', String(svc.audio.gainDb ?? 0),
    '-s', isAlsa || isAes67 ? String(alsaSilenceSec(svc)) : '180'  // silence timeout 180s (sound card / AES67: see alsaSilenceSec)
  );

  // 6. Output (ZMQ)
  args.push('-o', `tcp://localhost:${svc.network.ediOutputTcp.port}`);

  // 7. MTA + PAD
  args.push('-w', mtaPath, '-P', svc.pad.fifoName);

  if (isHls) return hlsCommand(activeUri, args, svc.audio.channels ?? 2, svc.audio.sampleRateHz ?? 48000);
  return { bin: 'odr-audioenc', args };
}

// Probe encoder: minimal odr-audioenc to detect audio presence on a URI.
// Sends to a ZMQ sink port (nobody listening). Exits after -s seconds of silence.
// No PAD, no MTA, mono 32kbps to minimize CPU load.
export function buildProbeCommand(uri, mode) {
  const isGst = String(mode || '').toUpperCase().includes('GST');
  const sourceFlag = isGst ? '-G' : '-v';
  const isAlsa = String(mode || '').toUpperCase() === 'ALSA';   // sound card main source: is the sound back?
  const isAes67 = String(mode || '').toUpperCase() === 'AES67';
  if (!isAlsa && !isAes67 && isHlsStream(uri)) {
    return hlsCommand(uri, ['-c', '1', '-b', '32', '-r', '48000', '-g', '0', '-s', '15', '-o', 'tcp://localhost:9099'], 1, 48000);
  }
  return {
    bin: 'odr-audioenc',
    args: [
      ...(isAlsa ? ['-d', uri] : isAes67 ? [aes67Arg(uri)] : [sourceFlag, uri]),
      '-c', '1',      // mono — less CPU
      '-b', '32',     // 32 kbps minimum
      '-r', '48000',
      '-g', '0',
      '-s', '15',     // silence timeout = probe duration
      '-o', 'tcp://localhost:9099'
    ]
  };
}

export function buildDabMuxCommand(muxPath) {
  return { bin: 'odr-dabmux', args: ['-e', muxPath] };
}

// Generate dabmod.ini content from parameters
// soapy (optional): { device, txGain, freqHz, masterClockRate, bandwidth, txAntenna } = odr-dabmod drives
// the SDR itself through SoapySDR instead of writing to the FIFO read by hackrf_transfer. Values are the
// final ones (the caller adapts them to the device). bandwidth 0 / txAntenna '' = not written (driver default).
export function buildDabModConfig({ source, maxFramesQueued, gainmode, digitalGain, rate, filtertapsPath, fifoPath, soapy }) {
  const output = soapy ? [
    '[output]',
    'output=soapysdr',
    '',
    '[soapyoutput]',
    `device=${soapy.device}`,
    `master_clock_rate=${soapy.masterClockRate || 0}`,
    `txgain=${soapy.txGain}`,
    `frequency=${soapy.freqHz}`,
    ...(soapy.bandwidth ? [`bandwidth=${soapy.bandwidth}`] : []),
    ...(soapy.txAntenna ? [`tx_antenna=${soapy.txAntenna}`] : [])
  ] : [
    '[output]',
    'output=file',
    '',
    '[fileoutput]',
    'format=s8',
    `filename=${fifoPath}`
  ];
  return [
    '[remotecontrol]',
    'telnet=1',
    'telnetport=2121',
    '',
    '[input]',
    'transport=edi',
    `source=${source}`,
    `max_frames_queued=${maxFramesQueued}`,
    '',
    '[modulator]',
    `gainmode=${gainmode}`,
    `digital_gain=${digitalGain}`,
    `rate=${rate}`,
    '',
    '[firfilter]',
    'enabled=1',
    `filtertapsfile=${filtertapsPath}`,
    '',
    ...output
  ].join('\n') + '\n';
}

// hackrf_transfer command builder
export function buildHackrfTransferCommand({ fifoPath, freqHz, txGain, rate }) {
  return {
    bin: 'hackrf_transfer',
    args: [
      '-t', fifoPath,
      '-f', String(freqHz),
      '-x', String(txGain),
      '-a', '1',
      '-s', String(rate),
      '-b', '1750000'
    ]
  };
}
