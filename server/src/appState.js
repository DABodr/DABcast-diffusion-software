import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { nanoid } from 'nanoid';
import { ensureDir, readJson, writeJson, safeExists } from './fsutil.js';
import { buildMuxConfig } from './odr/muxBuilder.js';
import { convertToSlide as convertSlideImage, slideVersion } from './slideImage.js';
import { buildAudioEncCommand, buildDabMuxCommand, buildPadEncCommand, buildDabModConfig, buildHackrfTransferCommand, buildProbeCommand } from './odr/commandBuilder.js';
import { localHackrfOutput, sdrDeviceString, SDR_DEVICES, SDR_MAX_DIGITAL_GAIN, srtOutputs } from './odr/outputs.js';
import { getDabmodValue } from './odr/dabmodRc.js';
import { DEFAULT_FILTERTAPS } from './odr/filtertaps.js';
import { validateService, normalizePi, normalizeLinking } from './odr/validate.js';
import { queryDabmux, normalizeValues, dabmuxRcSet } from './odr/dabmuxStats.js';
import { ALLOWED_BITRATES_KBPS, DEFAULT_BITRATE_KBPS, DEFAULT_ZMQ_BUFFER, DEFAULT_ZMQ_PREBUFFER, DEFAULT_DEMO_PRESET_ID, DAB_FREQ_TABLE } from './defaults.js';
import { estimateCU, sumCU } from './cu.js';
import { buildDlPlusFileContent, buildDlPlusForText, writeTextFileAtomicIfChanged, parseNowPlaying, cleanDlsText, stripTitleJunk } from './utils/dlplus.js';
import { parseJsonFeed, decodeHtmlEntities } from './utils/jsonKeys.js';
import { takenMuxPorts } from './utils/portsInUse.js';
import { lookupCover, splitArtistTitle } from './coverLookup.js';
import { StreamBufferManager, DROPOUT_START_PREFILL_MAX_SEC, DROPOUT_SWITCH_PREFILL_SEC, DROPOUT_BUFFER_MAX_SEC } from './streamBuffer.js';
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined'
  ? __APP_VERSION__
  : (() => { try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version; } catch { return '0.0.0'; } })();

function nowMs() { return Date.now(); }
// input.dropoutBufferSec: whole seconds 0 (off, absent in old presets) … DROPOUT_BUFFER_MAX_SEC
function dropoutSec(v) {
  const n = Math.round(Number(v) || 0);
  return n <= 0 ? 0 : Math.min(DROPOUT_BUFFER_MAX_SEC, Math.max(2, n));
}

// ON AIR changes of fields written into the .mux, saved with `deferMux: true` (service form, 'Apply later'):
// kept in this._pendingMux { id: { 'dab.bitrateKbps': 96, … } }, NEVER in this.preset — the encoders restarted
// ON AIR (crash, switch, gain) use this.preset: a new bitrate there while odr-dabmux still expects the old one
// would break the service. Applied as soon as the multiplex is off (end of Stop, Start, load), all or nothing.
// runtime/pending-mux.json keeps them across a DABcast restart. PI excluded (it renames the service).
const PENDING_MUX_FIELDS = ['enabled', 'identity.ps8', 'identity.ps16', 'identity.pty', 'identity.languageHex',
  'dab.bitrateKbps', 'dab.protectionLevel', 'dab.eepMode', 'dab.padSize', 'pad.sls.enabled',
  'audio.sampleRateHz', 'audio.codec', 'audio.channels',
  'input.zmqBuffer', 'input.zmqPrebuffering', 'input.ediTransport', 'network.ediOutputTcp.port',
  'ui.order',   // sub_1…sub_N order: set only by reorderServices ON AIR (_deferOrder), never by a service PATCH
  'linking',    // service linking (FIG 0/6, 0/21, 0/24): an object, compared as JSON (sameMuxValue)
  'input.mode'];   // only from an encoder to ZMQ / EDI direct, or between those (muxInputKind): the .mux input changes
// What the .mux input of a service is: zmq from a local odr-audioenc (GStreamer, VLC, ALSA, AES67), or a direct
// input (ZMQ / EDI from an external encoder). A change of kind ON AIR used to be applied at once: the encoder was
// (re)started while the running odr-dabmux still expected the other input — no data until the mux was restarted.
const muxInputKind = (mode) => { const m = String(mode || '').toUpperCase(); return m === 'ZMQ' || m === 'EDI' ? m : 'ENC'; };
const getPath = (o, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
// value used when the field is absent (old presets; the form sends it filled in): absent = this value, not a change
const PENDING_MUX_DEFAULTS = { enabled: true, 'identity.ps16': '', 'dab.eepMode': 'A', 'dab.padSize': 58, 'pad.sls.enabled': true,
  'audio.sampleRateHz': 48000, 'audio.channels': 2, 'input.zmqBuffer': DEFAULT_ZMQ_BUFFER,
  'input.zmqPrebuffering': DEFAULT_ZMQ_PREBUFFER, 'input.ediTransport': 'udp' };
const onAirValue = (svc, p) => getPath(svc, p) ?? PENDING_MUX_DEFAULTS[p];
// equal values: objects (linking) by their JSON, absent = null
// a waiting value as text for the log (linking: 'FM F201 98.5 101.2 · DAB F4F4@4FFF', off when absent)
const muxValueText = (p, v) => (p !== 'linking' ? v
  : !v?.enabled ? 'off'
    : [...(v.fm || []).map((f) => `FM ${String(f.pi).slice(2)} ${(f.freqs || []).join(' ')}`.trim()),
      ...(v.dab || []).map((d) => `DAB ${String(d.sid).slice(2)}@${String(d.eid).slice(2)}${d.channel ? ` ${d.channel}` : ''}`)].join(' · '));
const sameMuxValue = (a, b) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
function withPendingMux(svc, changes) {
  const s = structuredClone(svc);
  for (const [p, val] of Object.entries(changes || {})) {
    const ks = p.split('.');
    let cur = s;
    for (const k of ks.slice(0, -1)) { if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {}; cur = cur[k]; }
    cur[ks[ks.length - 1]] = val;
  }
  return s;
}
// Values of a PATCH body for those fields, same type checks as setService (values checked again by validateService)
function pendingMuxValues(patch) {
  const ok = {
    'identity.ps8': (v) => typeof v === 'string', 'identity.ps16': (v) => typeof v === 'string',
    'dab.eepMode': (v) => typeof v === 'string', 'audio.codec': (v) => typeof v === 'string',
    'pad.sls.enabled': (v) => typeof v === 'boolean', enabled: (v) => typeof v === 'boolean',
    'input.ediTransport': (v) => v === 'udp' || v === 'tcp', 'input.mode': (v) => typeof v === 'string' && v !== '',
    'identity.pty': (v) => v != null, 'identity.languageHex': (v) => v != null,
    'network.ediOutputTcp.port': (v) => v != null,
    linking: (v) => typeof v === 'object'
  };
  const out = {};
  for (const p of PENDING_MUX_FIELDS) {
    if (p === 'ui.order') continue;   // the order of the whole multiplex: reorderServices only
    const v = getPath(patch, p);
    if (p === 'linking' && v === null) { out.linking = null; continue; }   // linking removed
    if (v === undefined || v === null || !(ok[p] || Number.isInteger)(v)) continue;
    out[p] = p === 'network.ediOutputTcp.port' ? Number(v) : p === 'linking' ? normalizeLinking(v) : p === 'input.mode' ? v.toUpperCase() : v;
  }
  return out;
}

// Failover constants
const FAILOVER_CRASH_THRESHOLD = 1;  // crashes before switching to backup
const FAILOVER_STABLE_MS = 30000;    // encoder must run 30s before crash counter resets
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;   // largest cover / logo downloaded (_downloadImage)
// Local modulator (SDR / HackRF) supervision by the watchdog (_superviseLocalModulator)
const MOD_STALL_MS = 15000;          // SoapySDR: no frame sent for 15 s = stalled (device unplugged)
const MOD_RETRY_MS = 30000;          // broken / stalled chain restarted every 30 s until it transmits
const MOD_STABLE_MS = 10000;         // hackrf_transfer chain: alive 10 s after a restart = back on air

/**
 * Resolve a value from a JSON object using dot-path, array index, and pipe fallbacks.
 * Examples: "artist", "now.artist", "data.0.name", "artist|name|label"
 * Returns empty string if not found.
 */
export function resolveFirst(data, keySpec) {
  if (!data || !keySpec) return '';
  const candidates = String(keySpec).split('|');
  for (const key of candidates) {
    let val = data;
    for (const part of key.split('.')) {
      if (val == null) break;
      val = Array.isArray(val) && /^\d+$/.test(part) ? val[Number(part)] : val[part];
    }
    if (val != null && val !== '') return String(val).trim();
  }
  return '';
}

// ── End of the current track (JSON mode) ──
// Many now-playing APIs keep returning the last song during ads / jingles, so its cover and title
// would stay on air. Rules, for every station, with no per-station setting:
//  - duration known (configured key, or a field next to the title): over at start + duration + grace;
//  - item type known (field next to the title): an ad / jingle is over at once (logo + default text),
//    a song is capped at trackMaxMin minutes (default 8), a show / talk / news is never cut;
//  - neither: never cut (previous behaviour). A show logo may legitimately stay for hours, and a
//    stale song cover during ads only lasts until the next song.
export const TRACK_END_GRACE_MS = 15000;
// Track start from an API value: epoch ms, epoch seconds or a date string. null if unusable
// (absent, unparsable, in the future or more than a day old: clock skew / stale data).
export function parseTimeMs(raw, nowMs = Date.now()) {
  if (raw == null || raw === '') return null;
  const str = String(raw).trim();
  let ms = null;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str);
    ms = n > 1e12 ? n : n > 1e9 ? n * 1000 : null;
  } else {
    const p = Date.parse(str);
    ms = Number.isFinite(p) ? p : null;
  }
  if (ms == null || ms > nowMs + 60000 || ms < nowMs - 24 * 3600 * 1000) return null;
  return ms;
}
// Track duration: seconds, milliseconds (values > 3600) or "mm:ss" / "hh:mm:ss". null if unusable.
// `unit` ('s' / 'ms', from the field name: durationUnitOf) overrides the > 3600 guess: radiofg.com sends
// "durationInSeconds":"3651" (a 1 h show), read as 3.6 s → item over after ~20 s, default DLS on air.
export function parseDurationMs(raw, unit = null) {
  if (raw == null || raw === '') return null;
  const str = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str);
    if (n <= 0) return null;
    if (unit === 's') return n * 1000;
    if (unit === 'ms') return n;
    return n > 3600 ? n : n * 1000;
  }
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(str);
  return m ? ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 : null;
}
// Unit told by a duration field name (last part of the key): 'ms', 's' or null (unknown → guess by value).
export function durationUnitOf(name) {
  const n = String(name || '').split('|')[0].split('.').pop().toLowerCase();
  if (/(ms|millis\w*)$/.test(n)) return 'ms';
  if (/(sec|secs|second|seconds)$/.test(n)) return 's';
  return null;
}
// Item type from an API value: 'song', 'ad' (ad / jingle / promo), 'other' (show, talk, news…), null.
export function classifyItemType(raw) {
  const t = String(raw ?? '').trim().toLowerCase();
  if (!t) return null;
  if (/\b(song|songs|music|musik|track|titel|title|chanson|titre|morceau)\b/.test(t)) return 'song';
  if (/\b(ad|ads|advert\w*|commercial\w*|spot|werbung|pub|publicit\w*|jingle\w*|promo\w*|sponsor\w*|trailer)\b/.test(t)) return 'ad';
  return 'other';
}
// Common field names next to the title, for APIs where no key is configured.
const SIBLING_NAMES = {
  start: ['start', 'starttime', 'start_time', 'started', 'startedat', 'started_at', 'playedat', 'played_at', 'playtime', 'play_time', 'airtime', 'air_time'],
  duration: ['duration', 'durationms', 'duration_ms', 'durationseconds', 'duration_seconds', 'durationinseconds', 'length', 'runtime'],
  type: ['type', 'kind', 'category', 'itemtype', 'item_type', 'class'],
};
// Value of a scalar field named like `kind` in the object holding the title, or the one above it
// (e.g. playHistories.0.start next to playHistories.0.track.title). null if none.
// withKey: { key, value } (key = the field name found) instead of the value.
export function findNearTitle(data, titleKeySpec, kind, withKey = false) {
  const parts = String(titleKeySpec || '').split('|')[0].split('.').filter(Boolean);
  const names = SIBLING_NAMES[kind] || [];
  for (let up = 1; up <= 2 && up <= parts.length; up++) {
    let obj = data;
    for (const p of parts.slice(0, parts.length - up)) {
      if (obj == null) break;
      obj = Array.isArray(obj) && /^\d+$/.test(p) ? obj[Number(p)] : obj[p];
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    for (const [k, v] of Object.entries(obj)) {
      if (names.includes(k.toLowerCase()) && v != null && v !== '' && typeof v !== 'object') return withKey ? { key: k, value: v } : v;
    }
  }
  return null;
}
// A list that announces the next item before it plays (Fun Radio /ws/live/<id>/last-tracks: [next,
// current, previous…], each with startDate / endDate): when the item of the configured index (first list
// index of the title key, e.g. "0" in "0.title") has a start time in the future, the keys are moved to the
// item of the same list that started last (start ≤ now). Any other case: keys unchanged (previous behaviour).
const ITEM_START_NAMES = [...SIBLING_NAMES.start, 'startdate', 'start_date', 'startsat', 'starts_at', 'begin'];
function itemStartMs(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  for (const [k, v] of Object.entries(item)) {
    if (!ITEM_START_NAMES.includes(k.toLowerCase()) || v == null || v === '' || typeof v === 'object') continue;
    const s = String(v).trim();
    const n = /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
    const ms = Number.isFinite(n) ? (n > 1e12 ? n : n > 1e9 ? n * 1000 : null) : Date.parse(s);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}
export function onAirItemKeys(data, keys, nowMs = Date.now()) {
  const parts = String(keys.titleKey || '').split('|')[0].split('.').filter(Boolean);
  const i = parts.findIndex((p) => /^\d+$/.test(p));
  if (i < 0) return keys;
  let list = data;
  for (const p of parts.slice(0, i)) list = list == null ? null : list[p];
  if (!Array.isArray(list)) return keys;
  const cur = Number(parts[i]);
  const curStart = itemStartMs(list[cur]);
  if (curStart == null || curStart <= nowMs) return keys;          // configured item already on air: unchanged
  let best = -1, bestStart = -Infinity;
  list.forEach((item, j) => { const s = itemStartMs(item); if (s != null && s <= nowMs && s > bestStart) { best = j; bestStart = s; } });
  if (best < 0) return keys;
  const prefix = parts.slice(0, i).concat(String(cur)).join('.');
  const moved = parts.slice(0, i).concat(String(best)).join('.');
  const remap = (spec) => (spec ? String(spec).split('|').map((k) => (k === prefix || k.startsWith(`${prefix}.`) ? moved + k.slice(prefix.length) : k)).join('|') : spec);
  return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, remap(v)]));
}
// When the item is over (ms epoch), or null = never.
export function trackEndMs({ startMs = null, durationMs = null, firstSeenMs = null, maxMin = 8, itemType = null }) {
  const from = startMs ?? firstSeenMs;
  if (from == null) return null;
  if (durationMs != null) return from + durationMs + TRACK_END_GRACE_MS;
  if (itemType === 'ad') return from;   // ad / jingle: logo + default text right away
  if (itemType === 'song') {
    const cap = Number(maxMin) > 0 ? Number(maxMin) * 60000 : 0;
    return cap ? from + cap : null;
  }
  return null;   // show / talk / unknown: never cut
}

// Why an encoder stopped, from its stderr: the last line that looks like an error ("Initialising input
// triggered exception: cannot open audio device plughw:CARD=X,DEV=0(No such device)", a stream that
// cannot be opened…). Shown on the service row and in the crash log line. null = no such line.
const ENC_ERROR_RE = /exception|cannot|could not|couldn't|error|failed|no such|not found|busy|refused|denied|unauthori[sz]ed|forbidden/i;
export function encoderErrorLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^In:\s*\[/.test(l) && ENC_ERROR_RE.test(l));
  return lines.length ? lines[lines.length - 1].slice(0, 200) : null;
}
// First line of odr-dabmux telling why it stops: its "<date> ERROR / ALERT / CRITICAL <message>" lines
// (e.g. a short label not in its label) or the what() of an exception ("Address already in use").
export function dabmuxErrorLine(line) {
  const l = String(line || '').trim();
  if (/ZMQ RC error/.test(l)) return null;   // remote control port taken: odr-dabmux goes on without it
  const m = /\b(?:ERROR|ALERT|CRITICAL)\s+(\S.*)$/.exec(l) || /\bwhat\(\):\s*(\S.*)$/.exec(l);   // what(): may follow a piece of date
  return m ? m[1].slice(0, 200) : null;
}
// Restarts in a row without a stable run: the service is shown ERROR (not RUNNING) until it runs
// FAILOVER_STABLE_MS (a wrong sound card or a dead stream used to show RUNNING between restarts)
const ENC_LOOP_CRASHES = 2;
// odr-dabmod is stopped with SIGINT: its clean shutdown closes the SDR. SIGTERM killed it at once and left
// the HackRF in TX mode (TX LED on after Stop). It takes ~1 s to exit; SIGKILL after 4 s as before.
export const DABMOD_STOP = { signal: 'SIGINT', timeoutMs: 4000 };
// EDI over SRT relay (srt-live-transmit) stopped while ON AIR: started again after this delay
export const SRT_RETRY_MS = 5000;
// SRT link losses (relay stats, srt-live-transmit -s:N -pf:json, counts per interval): packets dropped by the
// relay (too late to resend) → WARN at most every minute; packets lost and resent only → INFO at most every 10 min.
export const SRT_LOSS_WARN_MS = 60000;
export const SRT_LOSS_INFO_MS = 600000;
export function srtLossReport(st, line, now) {
  if (line[0] !== '{') return null;
  let s; try { s = JSON.parse(line).send; } catch { return null; }
  if (!s) return null;
  const p = st.loss || (st.loss = { lost: 0, resent: 0, dropped: 0, sinceMs: now, logMs: 0 });
  p.lost += Number(s.packetsLost) || 0; p.resent += Number(s.packetsRetransmitted) || 0; p.dropped += Number(s.packetsDropped) || 0;
  const warn = p.dropped > 0;
  if (!(warn || p.lost > 0) || now - p.logMs < (warn ? SRT_LOSS_WARN_MS : SRT_LOSS_INFO_MS)) return '';
  const min = Math.max(1, Math.round((now - p.sinceMs) / 60000));
  const msg = warn
    ? `${p.dropped} packet(s) dropped (not resent within the latency), ${p.lost} lost / ${p.resent} resent in ${min} min — the transmitter loses EDI frames: raise the latency on both ends`
    : `${p.lost} packet(s) lost on the way and resent in ${min} min (none dropped here; the transmitter drops those that arrive after its latency)`;
  Object.assign(p, { lost: 0, resent: 0, dropped: 0, sinceMs: now, logMs: now });
  return { msg, level: warn ? 'WARN' : 'INFO' };
}
// A HackRF 'sdr' output (no extra SoapySDR args) is driven by hackrf_transfer, not SoapySDR: tested on air,
// SoapySDR gave reception errors from digital gain 2.4 and no signal at 8, hackrf_transfer (odr-dabmod
// clipping its own s8 samples) stays decodable. Other SDR devices keep SoapySDR.
export function sdrUsesHackrfTransfer(hk) {
  return hk?.type === 'sdr' && hk.device === 'hackrf' && !hk.deviceArgs;
}
// SoapySDR overall HackRF gain 0-61 (VGA 0-47 + 14 dB amplifier) → hackrf_transfer -x with -a 1 (amplifier on)
export function hackrfTransferGain(txGain) {
  const g = Number(txGain);
  return Math.min(47, Math.max(0, Math.round((Number.isFinite(g) ? g : 61) - 14)));
}

// On the backup, stops in a row without a stable run (FAILOVER_STABLE_MS) before the main stream is
// tried again, even with "Back to main after" = 0: a dead backup must not loop forever while the main
// may be back. If the main fails again, the usual crash failover takes the backup.
const BACKUP_RETRY_MAIN_CRASHES = 2;
export function backupRetryMainDue(crashes, activeIsMainUri, hasDistinctBackup, mayFailover) {
  return !activeIsMainUri && !!hasDistinctBackup && mayFailover && crashes >= BACKUP_RETRY_MAIN_CRASHES;
}

// Encoder running but its odr-dabmux input receives nothing (state NoData) for this long, the encoder
// itself running for at least as long (start-up prebuffering excluded): it is stopped, and the next
// watchdog tick handles it as a crash (backup / restart). A blocked stream (GStreamer) may never end it.
const NODATA_RESTART_MS = 30000;
export function noDataRestartDue(rt, inputState, now) {
  if (inputState !== 'NoData') { rt.noDataSinceMs = 0; return false; }   // unknown (no stats) = no action
  if (!rt.noDataSinceMs) rt.noDataSinceMs = now;
  return now - rt.noDataSinceMs >= NODATA_RESTART_MS && now - (rt.lastStartMs || 0) >= NODATA_RESTART_MS;
}

// odr-dabmux input underruns (audio gaps on air) of every service ON, encoder or ZMQ/EDI direct input:
// a WARN line when the counter rises, at most one per service every UNDERRUN_LOG_EVERY_MS with the rise
// since the previous line. The first UNDERRUN_SETTLE_MS of each input are ignored (start-up prebuffering).
// Log only — no action on the encoder. track = per-service state kept by the watchdog.
const UNDERRUN_LOG_EVERY_MS = 5 * 60000;
const UNDERRUN_SETTLE_MS = 60000;
export function underrunReport(track, underruns, now) {
  if (!Number.isFinite(underruns)) return null;
  if (!track.firstMs) track.firstMs = now;
  if (now - track.firstMs < UNDERRUN_SETTLE_MS || track.base == null || underruns < track.base) {
    track.base = underruns; track.baseMs = now;   // start-up, or the counter restarted (dabmux restarted)
    return null;
  }
  const delta = underruns - track.base;
  if (delta <= 0 || now - (track.lastLogMs || 0) < UNDERRUN_LOG_EVERY_MS) return null;
  const report = { delta, sinceMs: now - track.baseMs, total: underruns };
  track.base = underruns; track.baseMs = now; track.lastLogMs = now;
  return report;
}
// Rise of the counter since the previous tick, after the same start-up settling (0 = none): kept by the
// watchdog in rt.underrunEvents [{ t, n }] for UNDERRUN_EVENTS_MS — the web page's badge (/api/state)
export const UNDERRUN_EVENTS_MS = 10 * 60000;
export function underrunRise(track, underruns, now) {
  if (!Number.isFinite(underruns)) return 0;
  const prev = track.prev;
  track.prev = underruns;
  if (!track.firstMs) track.firstMs = now;
  if (prev == null || underruns < prev || now - track.firstMs < UNDERRUN_SETTLE_MS) return 0;
  return underruns - prev;
}

// Parse odr-audioenc VU meter: "In: [LLLLLL|RRRRRR] P"
// Be tolerant to spacing after 'In:' (some builds use multiple spaces).
const LEVEL_STEREO_RE = /In:\s*\[(.{6})\|(.{6})\]/;
const LEVEL_MONO_RE = /In:\s*\[(.{6})\]/;
export function parseAudioLevel(text) {
  const countLevel = (s) => {
    let n = 0;
    for (const c of s) if (c !== ' ') n++;
    return n;
  };
  const ms = LEVEL_STEREO_RE.exec(text);
  if (ms) {
    return {
      left: countLevel(ms[1]),
      right: countLevel(ms[2]),
      clipLeft: ms[1].includes('!'),
      clipRight: ms[2].includes('!')
    };
  }
  const mm = LEVEL_MONO_RE.exec(text);
  if (mm) {
    const lvl = countLevel(mm[1]);
    const clip = mm[1].includes('!');
    return { left: lvl, right: 0, clipLeft: clip, clipRight: false, mono: true };
  }
  return null;
}

// Check if a stream URL is reachable.
// Strategy: try HEAD first (lightweight). If HEAD fails for ANY reason
// (timeout, 4xx, 5xx, network error), fall back to a short GET.
// Icecast/Shoutcast typically reject HEAD with 400/405, but some servers
// return 501 or 403, and slow networks can cause HEAD to timeout before
// we get a response — all of these are handled by the GET fallback.
async function headOk(url, timeoutMs = 3000) {
  if (!url) return false;

  // Step 1: try HEAD (doesn't open a stream listener slot)
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'HEAD', signal: ctrl.signal });
    if (res.ok || (res.status >= 300 && res.status < 400)) return true;
    // HEAD returned 4xx/5xx — fall through to GET
  } catch {
    // HEAD timed out or network error — fall through to GET
  } finally {
    clearTimeout(t);
  }

  // Step 2: GET fallback — abort as soon as headers arrive
  const ctrl2 = new AbortController();
  const t2 = setTimeout(() => ctrl2.abort(), timeoutMs);
  try {
    const res2 = await fetch(url, { method: 'GET', signal: ctrl2.signal });
    if (res2.ok || res2.status === 503) {
      // 200 = stream alive; 503 = stream full (encoder occupies the slot) = alive
      ctrl2.abort();
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(t2);
  }
}

// HTTP checks of every stream the watchdog looks at, run at the same time: a tick then lasts as long as
// the slowest check (≤ 2 × timeout). One after another, an unreachable address cost 6 s (HEAD + GET) and
// 18 unreachable services with a backup held each tick for ~216 s: crashes were seen minutes late and
// "previous iteration still running" was logged every 5 s.
export async function checkStreams(urls, check = headOk) {
  const uniq = [...new Set(urls.filter(Boolean))];
  const results = await Promise.all(uniq.map((u) => Promise.resolve().then(() => check(u)).catch(() => false)));
  return new Map(uniq.map((u, i) => [u, results[i] === true]));
}

// Which streams a watchdog tick asks for (HTTP), per service. The stream on air while its encoder runs:
// never — the encoder is trusted then (effectiveActiveOk = activeOk || encAlive), so the check was only
// load on the provider (a stream server banned our IP after 12-24 connections a minute). Encoder down:
// every stream of the service, every tick, as before (failure / switch decisions use them). Encoder
// running: a stream not in use (backup, or main while on backup) every STREAM_CHECK_IDLE_MS — the backup
// dot turns red after 30 s without success (15 s + a 6 s check + a 5 s tick stays under it), the return
// to main uses a result ≤ 15 s old.
export const STREAM_CHECK_IDLE_MS = 15000;
export function streamChecksDue({ mainUri, backupUri, activeUri, encAlive, lastCheck = {}, now }) {
  const active = activeUri || mainUri;
  const urls = [mainUri, backupUri && backupUri !== mainUri ? backupUri : null].filter(Boolean);
  if (!encAlive) return urls;
  return urls.filter((u) => u !== active && !(lastCheck?.[u] && now - lastCheck[u].at < STREAM_CHECK_IDLE_MS));
}

// Run time of an encoder that died: up to its real exit, not up to the tick that notices it
export function encoderRanMs(rt, now) {
  if (!rt?.lastStartMs) return 0;
  const end = rt.encExitMs && rt.encExitMs >= rt.lastStartMs ? rt.encExitMs : now;
  return Math.max(0, end - rt.lastStartMs);
}

// Station logo (metadata slsUrl) that fails to download: retried after 1 min, then 2, 4… up to 1 h, instead
// of at every metadata tick (a 404 logo was asked for every 5 s, all day long). A new address retries at once.
export const SLS_RETRY_MIN_MS = 60000;
export const SLS_RETRY_MAX_MS = 3600000;
export function slsRetryDue(rt, url, now) {
  const f = rt?.slsFail;
  return !f || f.url !== url || now >= f.retryAtMs;
}
export function noteSlsFailure(rt, url, now) {
  const fails = rt.slsFail?.url === url ? rt.slsFail.fails + 1 : 1;
  const delay = Math.min(SLS_RETRY_MAX_MS, SLS_RETRY_MIN_MS * 2 ** (fails - 1));
  rt.slsFail = { url, fails, retryAtMs: now + delay };
  return delay;
}

// Quick TCP connectivity check (~1s). Returns true if a TCP connection succeeds.
// For protocols without a TCP handshake (UDP, RTP, ALSA), returns true immediately
// to let the audio probe decide.
function quickTcpCheck(uri, timeoutMs = 1000) {
  return new Promise(resolve => {
    let parsed;
    try { parsed = new URL(uri); } catch { return resolve(false); }
    const host = parsed.hostname;
    const proto = parsed.protocol;
    // Non-TCP protocols: skip check, go straight to audio probe
    if (!host || /^(udp:|rtp:|alsa:|file:)/.test(proto)) return resolve(true);
    const port = Number(parsed.port) || (proto === 'https:' ? 443 : 80);
    const socket = new net.Socket();
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, timeoutMs);
    socket.connect(port, host, () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

// Metadata refresh period for modes that read local data (STREAM = ICY file written by
// odr-audioenc, NONE = fixed text). URL modes use the service's 'Refresh (sec)'.
const META_LOCAL_INTERVAL_SEC = 5;
// JSON metadata URL: wait up to 8 s (the 2.5 s default of _fetchText stays for the rest). Some APIs take
// 3-7 s to set up each HTTPS connection (radioradio.es TLS handshake): 2.5 s gave 'empty response' nearly every time
export const META_JSON_TIMEOUT_MS = 8000;
// During a track cover, the station logo comes back every N seconds unless the service sets
// metadata.logoEverySec (0 = cover only).
const LOGO_EVERY_DEFAULT_SEC = 40;
// No cover on air and several logos: metadata.logoRotateSec > 0 puts one logo at a time on air, the next one
// after N seconds (never before it was sent once). Absent / 0 = every logo in the air dir, odr-padenc
// sends them one after the other as fast as the PAD allows (previous behaviour).
const logoRotateSecOf = (svc) => Math.max(0, Math.min(3600, Math.round(Number(svc.metadata?.logoRotateSec) || 0)));
// time to send a slide once: X-PAD ≈ PAD bytes × ~24 AU/s (≈ 1.4 kB/s with PAD 58), + margin
function slideSendMs(svc, file) {
  const bytesPerSec = Math.max(200, (Number(svc.dab?.padSize) || 58) * 24);
  return Math.max(6000, Math.ceil(fs.statSync(file).size / bytesPerSec * 1000) + 4000);
}
// Metadata mode 'PUSH': the playout software sends the item (/api/push/:id); it goes through the JSON path
// with these fixed keys (the JSON key settings of the service are not used)
// Mode 'PUSH': an item pushed without a cover URL is usually followed by its cover file (/api/push/:id/cover).
// For this long after the item nothing new goes on air instead of the logo, so the logo does not flash
// between the item and its cover (whatever 'send the logo every' said, 0 included).
const PUSH_COVER_WAIT_MS = 4000;
const PUSH_META_KEYS = { artistKey: 'artist', titleKey: 'title', slsKey: 'cover', dlsKey: 'dls', typeKey: 'type', durationKey: 'duration', startKey: 'start' };

export class AppState {
  constructor({ settings, dataDir, logger, processManager }) {
    this.settings = settings;
    this.dataDir = dataDir;
    this.logger = logger;
    this.pm = processManager;

    this.presetsDir = path.resolve(dataDir, 'presets');
    this.runtimeDir = path.resolve(dataDir, 'runtime');
    this.logFile = path.resolve(dataDir, 'logs', 'dabweb.log');
    this._statePath = path.resolve(dataDir, 'runtime', 'state.json');
    ensureDir(this.presetsDir);
    ensureDir(this.runtimeDir);

    this.currentPresetId = DEFAULT_DEMO_PRESET_ID;
    this.preset = this._loadPreset(this.currentPresetId);
    this._repairDuplicatePorts();

    // muxRunning is always false on startup (orphan processes were already cleaned)
    this.muxRunning = false;
    this.muxStatus = 'off'; // 'off' | 'on' | 'fail'
    this.lastError = null;
    this.muxSinceMs = Date.now(); // timestamp of last ON/OFF transition
    this._persistMuxState(false);
    this.watchdogTimer = null;
    this.metadataTimer = null;
    this.serviceRuntime = new Map();

    // CRITICAL FIX: Locks to prevent race conditions
    this._watchdogRunning = false;        // Guard flag for watchdog loop
    this._switchLocks = new Map();        // Per-service locks for URI switching
    this._probeTimer = null;              // Probe loop timer
    this._probeRunning = false;           // Guard flag for probe loop
    this._pushedMeta = new Map();         // service id -> last item pushed by the playout (mode PUSH), kept across Start / Stop
    this._pushedCovers = new Map();       // service id -> { token, buf } cover file pushed for that item
    this._pushSeq = 0;
    // Anti-dropout buffers (input.dropoutBufferSec, streamBuffer.js): level shown in rt.dropout (display only)
    this.streamBuffers = new StreamBufferManager({ logger: this.logger, onStatus: (id, st) => {
      const rt = this.serviceRuntime.get(id);
      if (rt) rt.dropout = st || null;
    } });

    this._initRuntime();
    this._imgBinLogged = false;

    // Changes saved 'for the next multiplex restart' (see PENDING_MUX_FIELDS): the mux is off here → applied now
    this._pendingMuxPath = path.resolve(this.runtimeDir, 'pending-mux.json');
    this._pendingMux = this._loadPendingMux();
    this._applyPendingMux('load');
  }

  _loadPendingMux() {
    const raw = readJson(this._pendingMuxPath, {});
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [id, ch] of Object.entries(raw)) {
      if (!this.preset.services.some((s) => s.id === id) || !ch || typeof ch !== 'object') continue;
      const kept = Object.fromEntries(Object.entries(ch).filter(([p]) => PENDING_MUX_FIELDS.includes(p)));
      if (Object.keys(kept).length) out[id] = kept;
    }
    return out;
  }

  _savePendingMux() {
    try { writeJson(this._pendingMuxPath, this._pendingMux); } catch (e) {
      this.logger.line('mux', `changes waiting for a restart not written to disk: ${e.message}`, 'WARN');
    }
  }

  // Applies every change waiting for a multiplex restart, only while the mux is off; all or nothing:
  // a change that no longer fits (capacity, port, validation) keeps the previous settings and is reported.
  _applyPendingMux(reason) {
    const ids = Object.keys(this._pendingMux || {});
    if (this.muxRunning || !ids.length) return true;
    const problems = [];
    const done = [];
    const services = this.preset.services.map((s) => {
      const ch = this._pendingMux[s.id];
      if (!ch) return s;
      const { errors, normalized } = validateService(withPendingMux(s, ch), ALLOWED_BITRATES_KBPS);
      if (errors.length) { problems.push(`${s.identity?.ps8 || s.id}: ${errors.join(' ')}`); return s; }
      done.push(`${s.identity?.ps8 || s.id} (${Object.entries(ch).map(([p, v]) => `${p} ${muxValueText(p, getPath(s, p)) ?? '—'} → ${muxValueText(p, v)}`).join(', ')})`);
      return normalized;
    });
    const ports = services.map((s) => s.network?.ediOutputTcp?.port).filter((p) => p != null);
    if (new Set(ports).size !== ports.length) problems.push('two services would use the same input port');
    const cu = sumCU(services) + this._spiCu();
    if (cu > 864) problems.push(`capacity ${cu} CU (max 864)`);
    if (problems.length) {
      const msg = `Changes waiting for a multiplex restart NOT applied (${reason}): ${problems.join(' · ')} — previous settings kept: change or discard them`;
      // logged (WARN, alerts) once while the reason is the same: a restart tries it at stop, load and start
      const why = problems.join(' · ');
      if (why !== this._pendingRefusedWhy) this.logger.line('mux', msg, 'WARN');
      this._pendingRefusedWhy = why;
      this.lastError = msg;
      return false;
    }
    this._pendingRefusedWhy = null;
    // new service order waiting: the services array follows it, as after reorderServices (stable sort)
    if (ids.some((id) => 'ui.order' in this._pendingMux[id])) services.sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0));
    this.preset.services = services;
    this._savePreset();
    this._pendingMux = {};
    this._savePendingMux();
    this.logger.line('mux', `changes waiting for a restart applied (${reason}): ${done.join(' · ')}`);
    return true;
  }

  // Services as they will be after the multiplex restart (changes waiting applied): capacity checks of the
  // other screens that also take effect at the next Start (SPI bit rate)
  plannedServices() {
    return this.preset.services.map((s) => withPendingMux(s, this._pendingMux?.[s.id]));
  }

  // 'Discard' of the waiting changes: one service, or all of them (id omitted)
  discardPendingMux(id, field) {
    if (field === 'ui.order') {   // the new order is one change for the whole multiplex
      for (const [sid, ch] of Object.entries(this._pendingMux)) {
        delete ch['ui.order'];
        if (!Object.keys(ch).length) delete this._pendingMux[sid];
      }
    } else if (id && !field) {   // one service: its place in the new order stays (discarded on its own)
      const order = this._pendingMux[id]?.['ui.order'];
      if (order !== undefined) this._pendingMux[id] = { 'ui.order': order }; else delete this._pendingMux[id];
    } else if (id && field && this._pendingMux[id]) {   // one change only (row ON / OFF button clicked again)
      const rest = { ...this._pendingMux[id] };
      delete rest[field];
      // what is left must still fit (e.g. OFF cancelled while another service waits to use its CU)
      const after = this.preset.services.map((s) => withPendingMux(s, s.id === id ? rest : this._pendingMux[s.id]));
      const cu = sumCU(after) + this._spiCu();
      if (cu > 864) throw new Error(`Cannot cancel: the other changes waiting would need ${cu} CU (max 864) — cancel those first`);
      if (!after.some((s) => s.enabled !== false)) throw new Error('Cannot cancel: every service would be OFF');
      delete this._pendingMux[id][field];
      if (!Object.keys(this._pendingMux[id]).length) delete this._pendingMux[id];
    } else if (!id) this._pendingMux = {};
    this._savePendingMux();
    this.logger.line('mux', `changes waiting for a restart discarded (${id || 'all services'}${field ? `: ${field}` : ''})`);
  }

  // A change saved with deferMux: merged with the ones already waiting for this service, checked as if
  // applied now (validation, input port, capacity of the whole multiplex). Returns them ({} = none left).
  _deferMuxChanges(existing, current, patch) {
    const pi = patch.identity?.pi;
    if (pi && normalizePi(pi) && normalizePi(pi) !== normalizePi(existing.identity?.pi)) {
      throw new Error('A PI change renames the service: it needs the multiplex restarted now (Restart now).');
    }
    const changes = { ...(this._pendingMux[existing.id] || {}), ...pendingMuxValues(patch) };
    for (const p of Object.keys(changes)) if (sameMuxValue(onAirValue(current, p), changes[p])) delete changes[p];
    const port = changes['network.ediOutputTcp.port'];
    if (port !== undefined) {
      this._checkInputPort(port, existing.id);
      const other = Object.entries(this._pendingMux).find(([oid, och]) => oid !== existing.id && och['network.ediOutputTcp.port'] === port);
      if (other) throw new Error(`Port ${port} is already waiting for another service (${other[0]})`);
    }
    const candidate = withPendingMux(current, changes);
    const { errors } = validateService(candidate, ALLOWED_BITRATES_KBPS);
    if (errors.length) throw new Error(errors.join(' '));
    const after = this.preset.services.map((s) => (s.id === existing.id ? candidate : withPendingMux(s, this._pendingMux[s.id])));
    this._checkLinkLsn(candidate, after);
    if (!after.some((s) => s.enabled !== false)) throw new Error('At least one service must stay ON — use Stop instead.');
    const cu = sumCU(after) + this._spiCu();
    if (cu > 864) throw new Error(`Capacity exceeded with the changes waiting for a restart: ${cu} CU (max 864)`);
    return changes;
  }

  // ON AIR: service name (PS8 / PS16) and PTY sent to the running odr-dabmux through its remote control
  // (remotecontrol.zmqendpoint) instead of waiting for a restart — they only change FIG 1/1 and FIG 0/17.
  // Applied → saved in the preset at once (and dropped from the changes waiting for a restart). Not
  // applied (no remote control, refused, no answer, a comma: dabmux splits 'label,short' on it) → the
  // field is left to the caller, which keeps it waiting for the restart as before. Only for a service ON
  // the running .mux (srv_N = same order / filter as muxBuilder). Returns { applied: [...], error }.
  async applyLiveIdentity(id, patch) {
    const out = { applied: [], error: '' };
    const idx = this.preset.services.findIndex((s) => s.id === id);
    const svc = this.preset.services[idx];
    if (!this.muxRunning || !svc || svc.enabled === false || !patch?.identity) return out;
    const pi = patch.identity.pi;
    if (pi && normalizePi(pi) && normalizePi(pi) !== normalizePi(svc.identity?.pi)) return out;   // restart anyway
    const next = structuredClone(svc);
    if (typeof patch.identity.ps8 === 'string') next.identity.ps8 = patch.identity.ps8;
    if (typeof patch.identity.ps16 === 'string') next.identity.ps16 = patch.identity.ps16;
    if (patch.identity.pty != null) next.identity.pty = patch.identity.pty;
    const { errors, normalized } = validateService(next, ALLOWED_BITRATES_KBPS);
    if (errors.length) return out;   // setService reports it
    this._checkName(id, normalized.identity, svc.identity);
    const label = (v) => String(v ?? '').replace(/"/g, "'").replace(/[\u0000-\u001f\u007f]/g, ' ');   // as the .mux
    const nameChanged = normalized.identity.ps8 !== svc.identity.ps8 || (normalized.identity.ps16 || '') !== (svc.identity.ps16 || '');
    const ptyChanged = (normalized.identity.pty ?? 10) !== (svc.identity.pty ?? 10);
    if (!nameChanged && !ptyChanged) return out;
    const m = String(this.settings?.dabmux?.zmqEndpoint || `tcp://lo:${this.settings?.dabmux?.zmqPort || 12722}`).match(/^tcp:\/\/([^:]+):(\d+)$/);
    if (!m) { out.error = 'odr-dabmux remote control not configured'; return out; }
    const host = /^(lo|\*|0\.0\.0\.0|localhost)$/.test(m[1]) ? '127.0.0.1' : m[1];
    const pos = this.preset.services.filter((s) => s.enabled !== false)
      .sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0)).findIndex((s) => s.id === id);
    const mod = `srv_${pos + 1}`;
    const port = Number(m[2]);
    // a 'set' that fails or times out may still have been taken (dabmux answered late, seen just after a
    // Start): the value on air is read back, so the preset never disagrees with what is broadcast
    const setChecked = async (param, value) => {
      try { await dabmuxRcSet(port, mod, param, value, { host, timeoutMs: 3000 }); } catch (e) {
        let now = null;
        try { now = await queryDabmux(port, ['get', mod, param], { host, timeoutMs: 3000, parts: true }); } catch { /* keep e */ }
        if (now?.[0] !== value) throw e;
      }
    };
    const done = {};
    if (nameChanged) {
      const long = label(normalized.identity.ps16 || normalized.identity.ps8), short = label(normalized.identity.ps8);
      if (long.includes(',') || short.includes(',')) out.error = 'a comma in the name cannot be sent to the running multiplex';
      else {
        try {
          await setChecked('label', `${long},${short}`);
          done['identity.ps8'] = normalized.identity.ps8; done['identity.ps16'] = normalized.identity.ps16;
        } catch (e) { out.error = `name: ${e.message}`; }
      }
    }
    if (ptyChanged) {
      try {
        await setChecked('pty', String(normalized.identity.pty ?? 10));
        done['identity.pty'] = normalized.identity.pty;
      } catch (e) { out.error = [out.error, `PTY: ${e.message}`].filter(Boolean).join(', '); }
    }
    if (!Object.keys(done).length) {
      this.logger.line(`svc:${id}`, `not changed on air (${out.error}): kept for the next multiplex restart`, 'WARN');
      return out;
    }
    // the service may have changed during the awaits (edit, delete): saved only if still there
    const cur = this.preset.services.find((s) => s.id === id);
    if (!cur) return out;
    const before = `${cur.identity.ps8}${cur.identity.ps16 ? ` / ${cur.identity.ps16}` : ''} PTY ${cur.identity.pty ?? 10}`;
    for (const [p, v] of Object.entries(done)) cur.identity[p.split('.')[1]] = v;
    this._savePreset();
    // the PTY is on air now: the row's PENDING hint (rt.pendingRestart, setService) must not list it
    const rt = this.serviceRuntime.get(id);
    if ('identity.pty' in done && rt?.appliedConfig) {
      rt.appliedConfig.pty = done['identity.pty'];
      if (rt.pendingRestart) rt.pendingRestart = rt.pendingRestart.filter((k) => k !== 'pty');
    }
    const waiting = this._pendingMux?.[id];
    if (waiting && Object.keys(done).some((p) => p in waiting)) {
      for (const p of Object.keys(done)) delete waiting[p];
      if (!Object.keys(waiting).length) delete this._pendingMux[id];
      this._savePendingMux();
    }
    out.applied = Object.keys(done);
    this.logger.line(`svc:${id}`, `changed on air without restart: ${before} → ${cur.identity.ps8}${cur.identity.ps16 ? ` / ${cur.identity.ps16}` : ''} PTY ${cur.identity.pty ?? 10}${out.error ? ` (not applied: ${out.error})` : ''}`);
    return out;
  }

  // Station name: two services with the same PS8 (or the same PS16) cannot be told apart on a receiver.
  // Upper / lower case ignored. Checked only when the name is new or changes: a multiplex that already
  // has twins loads and stays editable. Names on air and names waiting for a restart both count.
  _checkName(id, identity, before = null) {
    const norm = (v) => String(v ?? '').trim().toLowerCase();
    for (const f of ['ps8', 'ps16']) {
      const name = norm(identity?.[f]);
      if (!name || (before && name === norm(before[f]))) continue;
      const other = [...this.preset.services, ...this.plannedServices()].find((s) => s.id !== id && norm(s.identity?.[f]) === name);
      if (other) throw new Error(`Name "${String(identity[f]).trim()}" is already used by service ${other.id}: choose another name.`);
    }
  }

  // Service linking: one linkage set number (LSN) per service of the multiplex (FIG 0/6 key)
  _checkLinkLsn(svc, services) {
    const lsn = svc.linking?.enabled ? svc.linking.lsn : null;
    if (!lsn) return;
    const other = services.find((s) => s.id !== svc.id && s.linking?.enabled && Number(s.linking.lsn) === lsn);
    if (other) throw new Error(`Linking: LSN ${lsn} is already used by ${other.identity?.ps8 || other.id} — choose another number.`);
  }

  _logMeta(svc, scope, msg, level) {
    this.logger.line(`svc:${svc.id}:meta`, `[${scope}] ${msg}`, level);
  }

  _loadPreset(id) {
    const p = path.resolve(this.presetsDir, `${id}.json`);
    const preset = readJson(p, null);
    if (!preset) {
      throw new Error(`Preset not found: ${p}`);
    }
    return preset;
  }

  _applyDefaults(svc) {
    // Apply missing defaults to imported service
    const id = svc.id || nanoid(8);
    return {
      id,
      enabled: svc.enabled !== false,
      identity: {
        pi: svc.identity?.pi || '0000',
        serviceIdHex: svc.identity?.serviceIdHex || `0x${svc.identity?.pi || '0000'}`,
        ps8: svc.identity?.ps8 || 'RADIO',
        ps16: svc.identity?.ps16 || null,
        languageHex: svc.identity?.languageHex || '0x0F',
        pty: Number.isInteger(svc.identity?.pty) ? svc.identity.pty : 10
      },
      dab: {
        bitrateKbps: ALLOWED_BITRATES_KBPS.includes(svc.dab?.bitrateKbps) ? svc.dab.bitrateKbps : DEFAULT_BITRATE_KBPS,
        protectionLevel: Number.isInteger(svc.dab?.protectionLevel) ? svc.dab.protectionLevel : 3,
        eepMode: svc.dab?.eepMode || 'A',
        padSize: Number.isInteger(svc.dab?.padSize) ? svc.dab.padSize : 58
      },
      input: {
        mode: svc.input?.mode || 'GSTREAMER',
        uri: svc.input?.uri || null,
        backupUri: svc.input?.backupUri || null,
        backupMode: svc.input?.backupMode || '',   // player of the backup stream ('' = same as main)
        zmqBuffer: Number.isInteger(svc.input?.zmqBuffer) ? svc.input.zmqBuffer : DEFAULT_ZMQ_BUFFER,
        zmqPrebuffering: Number.isInteger(svc.input?.zmqPrebuffering) ? svc.input.zmqPrebuffering : DEFAULT_ZMQ_PREBUFFER,
        encoderBufferMs: Number.isInteger(svc.input?.encoderBufferMs) ? svc.input.encoderBufferMs : 200,
        dropoutBufferSec: dropoutSec(svc.input?.dropoutBufferSec),   // anti-dropout buffer (web streams), 0 = off
        driftComp: svc.input?.driftComp === true,
        ediTransport: svc.input?.ediTransport === 'tcp' ? 'tcp' : 'udp'   // EDI direct input: UDP (default, old presets) or TCP
      },
      audio: {
        channels: Number.isInteger(svc.audio?.channels) ? svc.audio.channels : 2,
        sampleRateHz: Number.isInteger(svc.audio?.sampleRateHz) ? svc.audio.sampleRateHz : 48000,
        gainDb: typeof svc.audio?.gainDb === 'number' ? svc.audio.gainDb : 0,
        codec: svc.audio?.codec || 'HE-AAC v1 (SBR)'
      },
      pad: {
        enabled: true,
        fifoName: svc.pad?.fifoName || id.toUpperCase(),
        dlsFile: svc.pad?.dlsFile || `${id.toUpperCase()}.dls`,
        slideDir: svc.pad?.slideDir || 'slide',
        motDir: svc.pad?.motDir || `mot/${id.toUpperCase()}`,
        sls: { enabled: true, logoPath: null, ...svc.pad?.sls }
      },
      network: {
        ediOutputTcp: {
          host: svc.network?.ediOutputTcp?.host || '127.0.0.1',
          port: Number.isInteger(svc.network?.ediOutputTcp?.port) ? svc.network.ediOutputTcp.port : this._pickFreePort()
        }
      },
      watchdog: {
        enabled: svc.watchdog?.enabled !== false,
        silenceThresholdSec: svc.watchdog?.silenceThresholdSec ?? 10,
        warningThresholdSec: svc.watchdog?.warningThresholdSec ?? 5,
        switchToBackupOnSilence: svc.watchdog?.switchToBackupOnSilence !== false,
        returnToMainAfterSec: svc.watchdog?.returnToMainAfterSec ?? 60
      },
      metadata: {
        mode: svc.metadata?.mode || 'NONE',
        intervalSec: svc.metadata?.intervalSec ?? 10,
        url: svc.metadata?.url || null,
        artistKey: svc.metadata?.artistKey || 'artist',
        titleKey: svc.metadata?.titleKey || 'title',
        slsKey: svc.metadata?.slsKey || 'slide',
        defaultDls: svc.metadata?.defaultDls || '',
        slsUrl: svc.metadata?.slsUrl || null,
        slsBackColor: svc.metadata?.slsBackColor || '',
        slsFontColor: svc.metadata?.slsFontColor || '',
        defaultDlsAllowed: svc.metadata?.defaultDlsAllowed !== false,
        defaultSlsAllowed: svc.metadata?.defaultSlsAllowed !== false,
        dlsIncluded: svc.metadata?.dlsIncluded === true
      },
      dlplus: { enabled: svc.dlplus?.enabled !== false, ...svc.dlplus },
      ui: {
        order: svc.ui?.order ?? (this.preset.services.length + 1),
        ...svc.ui
      },
    };
  }

  _savePreset() {
    const p = path.resolve(this.presetsDir, `${this.preset.id}.json`);
    writeJson(p, this.preset);
  }

  _persistMuxState(running) {
    try {
      writeJson(this._statePath, { muxRunning: running, muxSinceMs: this.muxSinceMs, ts: new Date().toISOString() });
    } catch { /* non-critical */ }
  }

  _initRuntime() {
    for (const svc of this.preset.services) {
      this.serviceRuntime.set(svc.id, {
        status: 'STOPPED',
        activeUri: svc.input.uri,
        lastOkMainMs: 0,
        lastOkBackupMs: 0,
        lastSwitchMs: 0,
        failuresSinceMs: 0,
        lastMetaUpdateMs: 0,
        currentDls: '',
        currentSlsUrl: '',
        dlplusActive: false,
        warningSinceMs: 0,
        audioLevels: { left: 0, right: 0, clipLeft: false, clipRight: false },
        consecutiveCrashes: 0,  // Track encoder crash loops for failover
        lastStartMs: 0,         // Timestamp of last encoder spawn
        lastDeathMs: 0,         // Timestamp of last encoder death detection
        encWasAlive: false      // Encoder was alive on previous tick (for transition detection)
      });
    }
  }

  getState() {
    const services = this.preset.services.map((svc) => {
      const rt = this.serviceRuntime.get(svc.id) || { status: 'UNKNOWN' };
      const cu = estimateCU(svc.dab?.bitrateKbps ?? 0, svc.dab?.protectionLevel ?? 3, svc.dab?.eepMode);
      return {
        ...svc,
        cu,
        runtime: rt
      };
    });

    const error = this.lastError;
    if (error) this.lastError = null;

    return {
      muxRunning: this.muxRunning,
      muxStatus: this.muxStatus,
      muxSinceMs: this.muxSinceMs,
      lastError: error,
      preset: {
        id: this.preset.id,
        name: this.preset.name,
        services,
        // dataCu: the SPI data service when activated (page "SPI"), part of totalCu like in the multiplex
        capacity: {
          totalCu: services.reduce((a, s) => a + (s.enabled ? (s.cu ?? 0) : 0), 0) + this._spiCu(),
          maxCu: 864,
          dataCu: this._spiCu()
        }
      },
      settings: {
        dabmux: this.settings.dabmux,
        ensemble: this.settings.ensemble,
        autoStart: this.settings.autoStart ?? false
      },
      allowedBitratesKbps: ALLOWED_BITRATES_KBPS,
      appVersion: APP_VERSION,
      // { id: { 'dab.bitrateKbps': 96, … } } saved ON AIR 'for the next multiplex restart' (orange banner); {} = none
      pendingMux: this._pendingMux || {}
    };
  }

  listPresets() {
    const files = fs.readdirSync(this.presetsDir).filter((f) => f.endsWith('.json'));
    return files.map((f) => {
      const p = readJson(path.resolve(this.presetsDir, f), null);
      return p ? { id: p.id, name: p.name } : null;
    }).filter(Boolean);
  }

  setPreset(preset) {
    if (this.muxRunning) throw new Error('Cannot replace preset while ON AIR');
    if (!preset || !Array.isArray(preset.services)) {
      throw new Error('Invalid preset payload');
    }
    const next = structuredClone(preset);
    next.id = this.currentPresetId; // always save to the active slot (demo.json)
    next.name = String(preset.name || preset.id || next.id);
    next.services = next.services.map((svc, idx) => {
      const s = structuredClone(svc || {});
      if (!s.id) s.id = nanoid(8);
      s.ui = { ...(s.ui || {}), order: s.ui?.order ?? (idx + 1) };
      return s;
    });
    this.preset = next;
    this._repairDuplicatePorts();
    this._savePreset();
    if (Object.keys(this._pendingMux || {}).length) { this._pendingMux = {}; this._savePendingMux(); }   // they belonged to the previous preset
    this.serviceRuntime.clear();
    this._initRuntime();
  }

  upsertService(service) {
    if (!service || typeof service !== 'object') {
      throw new Error('Invalid service payload');
    }
    const next = structuredClone(service);
    if (!next.id) next.id = nanoid(8);
    this._checkName(next.id, next.identity, this.preset.services.find((s) => s.id === next.id)?.identity);
    // ON AIR: an imported service is forced OFF (not in the running .mux; ON/OFF button puts it on air).
    // Replacing an existing service is only allowed if it is OFF and its encoder is not running.
    if (this.muxRunning) {
      const cur = this.preset.services.find((s) => s.id === next.id);
      if (cur && (cur.enabled !== false || this.pm.isRunning(`svc:${cur.id}:audioenc`) || this.pm.isRunning(`svc:${cur.id}:padenc`))) {
        throw new Error('Cannot replace a service that is ON while ON AIR — turn it OFF first');
      }
      next.enabled = false;
    }
    next.ui = { ...(next.ui || {}), order: next.ui?.order ?? (this.preset.services.length + 1) };
    // A service exported from another mux keeps its port (9001, 9002…): if it is already used here,
    // give it a free one, otherwise odr-dabmux cannot bind both inputs ("Could not bind").
    const wantedPort = Number(next.network?.ediOutputTcp?.port);
    const portTaken = this.preset.services.some((s) => s.id !== next.id && s.network?.ediOutputTcp?.port === wantedPort);
    if (!Number.isInteger(wantedPort) || wantedPort < 1024 || wantedPort > 65535 || portTaken) {
      const port = this._pickFreePort();
      next.network = { ...next.network, ediOutputTcp: { host: '127.0.0.1', ...next.network?.ediOutputTcp, port } };
      this.logger.line('service', `${next.id}: input port ${Number.isNaN(wantedPort) ? '(none)' : wantedPort} already used or invalid — assigned ${port}`, 'WARN');
    }

    const { errors, warnings, normalized } = validateService(next, ALLOWED_BITRATES_KBPS);
    if (errors.length) throw new Error(errors.join(' '));
    this._checkSoundCard(normalized);
    this._checkLinkLsn(normalized, this.preset.services);
    if (warnings?.length) {
      warnings.forEach(w => this.logger.line('service', `${next.id}: ${w}`, 'WARN'));
    }

    const idx = this.preset.services.findIndex((s) => s.id === next.id);
    if (idx >= 0) {
      this.preset.services[idx] = normalized;
    } else {
      this.preset.services.push(normalized);
    }
    if (this._pendingMux?.[normalized.id]) { delete this._pendingMux[normalized.id]; this._savePendingMux(); }   // replaced by the import

    this.serviceRuntime.set(normalized.id, {
      status: 'STOPPED',
      activeUri: normalized.input?.uri || null,
      lastOkMainMs: 0,
      lastOkBackupMs: 0,
      lastSwitchMs: 0,
      failuresSinceMs: 0,
      lastMetaUpdateMs: 0,
      currentDls: '',
      currentSlsUrl: '',
      dlplusActive: false,
      warningSinceMs: 0
    });
    this._savePreset();

    // Download slide immediately if slsUrl is set
    if (normalized.metadata?.slsUrl) {
      this.downloadSlideForService(normalized).catch((err) => {
        this.logger.line('sls', `immediate slide download failed: ${err.message}`);
      });
    }

    return normalized;
  }

  setService(id, patch) {
    // mux off (failed start) with changes still waiting: applied first, else they would overwrite this edit later
    if (!this.muxRunning && this._pendingMux?.[id]) this._applyPendingMux('edit');
    const idx = this.preset.services.findIndex((s) => s.id === id);
    if (idx === -1) throw new Error(`Unknown service: ${id}`);

    // lock certain fields while ON AIR — except for a service that is OFF (left out of the .mux, no
    // encoder: same rule as deleteService) and stays OFF: nothing of it is on air, so editing it
    // never needs a multiplex restart. Turning it ON still goes through Stop → PATCH → Start.
    const existing = this.preset.services[idx];
    if (patch.identity) this._checkName(id, patch.identity, withPendingMux(existing, this._pendingMux?.[id]).identity);
    const offAir = existing.enabled === false && patch.enabled !== true
      && !this.pm.isRunning(`svc:${id}:audioenc`) && !this.pm.isRunning(`svc:${id}:padenc`);
    const locked = this.muxRunning && !offAir;
    // ON AIR 'Apply later': the .mux fields go to this._pendingMux instead of being ignored (see PENDING_MUX_FIELDS)
    const deferMux = locked && patch.deferMux === true;

    const next = structuredClone(existing);

    // Always editable (even when ON AIR) — ON / OFF waits with deferMux (the service stays as it is on air)
    if (typeof patch.enabled === 'boolean' && !deferMux) next.enabled = patch.enabled;
    if (patch.input) {
      next.input.uri = patch.input.uri ?? next.input.uri;
      next.input.backupUri = patch.input.backupUri ?? next.input.backupUri;
      // ON AIR, encoder ↔ ZMQ / EDI direct (or ZMQ ↔ EDI) changes the .mux input: waits for the restart (deferMux,
      // PENDING_MUX_FIELDS) or is ignored like the other .mux fields; GStreamer ↔ VLC ↔ ALSA ↔ AES67 applied now
      if (typeof patch.input.mode === 'string' && !(locked && muxInputKind(patch.input.mode) !== muxInputKind(next.input.mode))) next.input.mode = patch.input.mode;
      if (typeof patch.input.backupMode === 'string') next.input.backupMode = patch.input.backupMode;   // applied at the next switch
      if (Number.isInteger(patch.input.encoderBufferMs)) next.input.encoderBufferMs = patch.input.encoderBufferMs;
      if (patch.input.dropoutBufferSec !== undefined) next.input.dropoutBufferSec = dropoutSec(patch.input.dropoutBufferSec);
      if (typeof patch.input.driftComp === 'boolean') next.input.driftComp = patch.input.driftComp;
    }
    if (patch.audio) {
      if (typeof patch.audio.gainDb === 'number') next.audio.gainDb = patch.audio.gainDb;
    }
    // Language, PTY, Channels remain editable when ON AIR (with deferMux: they wait with the other .mux fields)
    if (patch.identity && !deferMux) {
      if (patch.identity.pty != null) next.identity.pty = patch.identity.pty;
      if (patch.identity.languageHex != null) next.identity.languageHex = patch.identity.languageHex;
    }
    if (patch.audio && !deferMux) {
      if (Number.isInteger(patch.audio.channels)) next.audio.channels = patch.audio.channels;
    }
    if (patch.metadata) {
      next.metadata = { ...(next.metadata || {}), ...(patch.metadata || {}) };
      // apply the new text / mode / URL at the next metadata tick (≤ 1 s), not after the interval
      const rtMeta = this.serviceRuntime.get(id);
      if (rtMeta) rtMeta.lastMetaUpdateMs = 0;
      // Clear DLS file when defaultDlsAllowed is turned off
      if (next.metadata.defaultDlsAllowed === false) {
        this._writeDlsFile(next, '');
        const rt = this.serviceRuntime.get(id);
        if (rt) rt.currentDls = '';
        this.logger.line(`svc:${id}`, 'cleared DLS (Show default DLS = No)');
      }
      // Cleanup cover.jpg when switching away from JSON mode
      const newMode = String(next.metadata.mode || 'NONE').toUpperCase();
      if (newMode !== 'JSON' && newMode !== 'PUSH') {
        const motDir = this._resolveMotDir(next);
        const coverPath = path.resolve(motDir, next.pad?.slideDir || 'slide', 'cover.jpg');
        if (safeExists(coverPath)) {
          try { fs.unlinkSync(coverPath); } catch { /* ignore */ }
          this.logger.line(`svc:${id}`, `removed cover.jpg (mode changed to ${newMode})`);
        }
        // Clear runtime SLS URL so frontend falls back to logo.jpeg
        const rt = this.serviceRuntime.get(id);
        if (rt) rt.currentSlsUrl = '';
        if (rt) rt.webCoverKey = undefined;   // Stream + 'Cover from the web': search the current song again (cached)
      }
    }
    if (patch.dlplus && typeof patch.dlplus.enabled === 'boolean') {
      const dlplusPrev = existing.dlplus?.enabled !== false;
      const dlplusNext = patch.dlplus.enabled !== false;
      if (!next.dlplus) next.dlplus = {};
      next.dlplus.enabled = patch.dlplus.enabled;
      // If DL+ enabled state changed, force immediate DLS rewrite on next metadata tick
      if (dlplusPrev !== dlplusNext) {
        const rt = this.serviceRuntime.get(id);
        if (rt) { rt.lastMetaUpdateMs = 0; rt.currentDls = ''; }
      }
    }
    if (patch.watchdog) {
      if (typeof patch.watchdog.enabled === 'boolean') next.watchdog.enabled = patch.watchdog.enabled;
      if (Number.isInteger(patch.watchdog.silenceThresholdSec)) next.watchdog.silenceThresholdSec = patch.watchdog.silenceThresholdSec;
      if (Number.isInteger(patch.watchdog.warningThresholdSec)) next.watchdog.warningThresholdSec = patch.watchdog.warningThresholdSec;
      if (typeof patch.watchdog.switchToBackupOnSilence === 'boolean') next.watchdog.switchToBackupOnSilence = patch.watchdog.switchToBackupOnSilence;
      if (Number.isInteger(patch.watchdog.returnToMainAfterSec)) next.watchdog.returnToMainAfterSec = patch.watchdog.returnToMainAfterSec;
    }

    // Editable ONLY when stopped (locked during ON AIR)
    if (!locked) {
      if (patch.identity) {
        if (patch.identity.pi) {
          const piRaw = String(patch.identity.pi).replace(/^0x/i, '').toUpperCase();
          next.identity.pi = piRaw;
          next.identity.serviceIdHex = `0x${piRaw}`;
          // Update service ID to match new PI (for MOT directory consistency)
          if (piRaw.length === 4) {
            next.id = piRaw;
          }
        }
        next.identity.ps8 = patch.identity.ps8 ?? next.identity.ps8;
        next.identity.ps16 = patch.identity.ps16 ?? next.identity.ps16;
      }
      if (patch.dab) {
        if (Number.isInteger(patch.dab.bitrateKbps)) {
          if (!ALLOWED_BITRATES_KBPS.includes(patch.dab.bitrateKbps)) {
            throw new Error(`Bitrate not allowed: ${patch.dab.bitrateKbps}`);
          }
          next.dab.bitrateKbps = patch.dab.bitrateKbps;
        }
        if (Number.isInteger(patch.dab.protectionLevel)) {
          next.dab.protectionLevel = patch.dab.protectionLevel;
        }
        if (typeof patch.dab.eepMode === 'string') next.dab.eepMode = patch.dab.eepMode;
        if (Number.isInteger(patch.dab.padSize)) next.dab.padSize = patch.dab.padSize;
      }
      // Slideshow on/off: also signalled in the .mux (userapp "slideshow"), so mux stopped only
      if (typeof patch.pad?.sls?.enabled === 'boolean') {
        next.pad = { ...next.pad, sls: { ...next.pad?.sls, enabled: patch.pad.sls.enabled } };
      }

      if (patch.audio) {
        if (Number.isInteger(patch.audio.sampleRateHz)) next.audio.sampleRateHz = patch.audio.sampleRateHz;
        if (typeof patch.audio.codec === 'string') next.audio.codec = patch.audio.codec;
      }

      if (patch.input) {
        if (Number.isInteger(patch.input.zmqBuffer)) next.input.zmqBuffer = patch.input.zmqBuffer;
        if (Number.isInteger(patch.input.zmqPrebuffering)) next.input.zmqPrebuffering = patch.input.zmqPrebuffering;
        if (patch.input.ediTransport === 'udp' || patch.input.ediTransport === 'tcp') next.input.ediTransport = patch.input.ediTransport;
      }

      // Service linking (.mux linking / frequency_information / other-services); null = removed
      if (patch.linking !== undefined) next.linking = patch.linking;

      // Mux input port (written to the .mux; for ZMQ/EDI direct it is the port the external encoder sends to)
      if (patch.network?.ediOutputTcp?.port != null) {
        const port = this._checkInputPort(patch.network.ediOutputTcp.port, existing.id);
        next.network = { ...next.network, ediOutputTcp: { ...next.network?.ediOutputTcp, port } };
      }
    }

    const { errors, warnings, normalized } = validateService(next, ALLOWED_BITRATES_KBPS);
    if (errors.length) throw new Error(errors.join(' '));
    this._checkSoundCard(normalized);
    this._checkLinkLsn(normalized, this.preset.services);
    if (warnings?.length) {
      warnings.forEach(w => this.logger.line('service', `${next.id}: ${w}`, 'WARN'));
    }
    const pendingNext = deferMux ? this._deferMuxChanges(existing, normalized, patch) : null;

    // CRITICAL: Check if PID changed (only allowed when mux is stopped)
    const pidChanged = existing.id !== normalized.id;
    if (pidChanged) {
      // Check if another service already uses this PID
      const collision = this.preset.services.find((s) => s.id === normalized.id && s.id !== existing.id);
      if (collision) {
        throw new Error(`Service ID ${normalized.id.toUpperCase()} already exists in multiplex`);
      }

      // Check if target directory already exists
      const newMotDir = path.resolve(this.dataDir, 'mot', normalized.id.toUpperCase());
      if (fs.existsSync(newMotDir)) {
        throw new Error(`MOT directory ${normalized.id.toUpperCase()} already exists`);
      }

      // Rename MOT directory if it exists
      const oldMotDir = path.resolve(this.dataDir, 'mot', existing.id.toUpperCase());
      if (fs.existsSync(oldMotDir)) {
        try {
          fs.renameSync(oldMotDir, newMotDir);
          this.logger.line(`svc:${id}`, `renamed MOT directory: ${existing.id.toUpperCase()} → ${normalized.id.toUpperCase()}`);
        } catch (err) {
          throw new Error(`Failed to rename MOT directory: ${err.message}`);
        }
      }

      // Update pad paths to match new ID
      normalized.pad.fifoName = normalized.id.toUpperCase();
      normalized.pad.dlsFile = `${normalized.id.toUpperCase()}.dls`;
      normalized.pad.motDir = `mot/${normalized.id.toUpperCase()}`;

      // Update serviceRuntime map (move runtime state to new ID)
      const rt = this.serviceRuntime.get(existing.id);
      if (rt) {
        this.serviceRuntime.delete(existing.id);
        this.serviceRuntime.set(normalized.id, rt);
      }
      // a service OFF waiting to be turned ON keeps its waiting changes under the new id
      if (this._pendingMux?.[existing.id]) {
        this._pendingMux[normalized.id] = this._pendingMux[existing.id];
        delete this._pendingMux[existing.id];
        this._savePendingMux();
      }

      this.logger.line(`svc:${id}`, `service ID changed: ${existing.id} → ${normalized.id}`);
    }

    // Detect if encoder needs restart (mode or URI changed while ON AIR)
    const uriChanged = existing.input.uri !== normalized.input.uri;
    const modeChanged = existing.input.mode !== normalized.input.mode;
    // a direct input on air (no encoder; its stream address waits with the input type) never restarts one
    const needRestart = locked && (modeChanged || uriChanged) && muxInputKind(normalized.input.mode) === 'ENC';
    // ON AIR gain change: restart only this service's encoder, on its active stream (same
    // in-place restart as the watchdog) — the mux and the other services keep running.
    const gainChanged = (existing.audio?.gainDb ?? 0) !== (normalized.audio?.gainDb ?? 0);
    // Same in-place restart for drift compensation (-D: VLC and GStreamer, see commandBuilder)
    const driftChanged = (existing.input?.driftComp === true) !== (normalized.input?.driftComp === true);
    // Anti-dropout buffer turned on / off or resized: same in-place restart (the buffer follows the new size)
    const dropoutChanged = (existing.input?.dropoutBufferSec || 0) !== (normalized.input?.dropoutBufferSec || 0);
    const gainRestart = locked && !needRestart && (gainChanged || driftChanged || dropoutChanged) && this.pm.isRunning(`svc:${id}:audioenc`);

    this.logger.line(`svc:${id}`, `setService: locked=${locked} uriChanged=${uriChanged} (${existing.input.uri} => ${normalized.input.uri}) needRestart=${needRestart}`, 'DEBUG');

    // ON AIR: these fields are saved now but only reach the encoder/mux at the next encoder
    // restart or mux Start. Expose them as rt.pendingRestart for a UI hint (display only).
    // rt is rebuilt by _initRuntime() at startMux(), which clears the hint.
    if (locked) {
      const rt = this.serviceRuntime.get(normalized.id);
      if (rt) {
        const pick = (s) => ({ enabled: s.enabled, gainDb: s.audio?.gainDb, channels: s.audio?.channels,
          encoderBufferMs: s.input?.encoderBufferMs, driftComp: s.input?.driftComp === true, pty: s.identity?.pty, languageHex: s.identity?.languageHex });
        const cur = pick(normalized);
        if (!rt.appliedConfig) rt.appliedConfig = pick(existing);
        if ((needRestart || gainRestart) && this.pm.isRunning(`svc:${id}:audioenc`)) {
          // encoder restarts below with the new config → encoder-level fields get applied
          Object.assign(rt.appliedConfig, { gainDb: cur.gainDb, channels: cur.channels, encoderBufferMs: cur.encoderBufferMs, driftComp: cur.driftComp });
        }
        rt.pendingRestart = Object.keys(cur).filter((k) => cur[k] !== rt.appliedConfig[k]);
      }
    }

    this.preset.services[idx] = normalized;
    this._savePreset();
    if (pendingNext) {
      if (Object.keys(pendingNext).length) this._pendingMux[normalized.id] = pendingNext;
      else delete this._pendingMux[normalized.id];
      this._savePendingMux();
      this.logger.line(`svc:${id}`, Object.keys(pendingNext).length
        ? `saved for the next multiplex restart: ${Object.entries(pendingNext).map(([p, v]) => `${p} ${muxValueText(p, v)}`).join(', ')}`
        : 'no change left waiting for a multiplex restart');
    }

    // input changed by the user: a new start — crash count and last encoder error of the old input cleared
    const rtIn = needRestart && this.muxRunning ? this.serviceRuntime.get(id) : null;
    if (rtIn) { rtIn.consecutiveCrashes = 0; rtIn.encLastError = null; }
    if (needRestart && this.pm.isRunning(`svc:${id}:audioenc`)) {
      this.logger.line(`svc:${id}`, `input changed while ON AIR — restarting encoder`);
      this._restartEncoderLatest(normalized.id, (svc) => svc.input.uri);
    } else if (rtIn && (!rtIn.activeUri || rtIn.activeUri === existing.input?.uri)) {
      // encoder down (restart loop on a wrong card / dead stream): the watchdog restarts it on
      // rt.activeUri — point it at the new input, else the correction was never used
      rtIn.activeUri = normalized.input?.uri;
      rtIn.encWasAlive = false;   // the last death belongs to the old input: not counted against the new one
      this.logger.line(`svc:${id}`, `input changed while the encoder is down — next restart uses ${normalized.input?.uri}`);
    }
    // Backup URL changed while the service is playing the backup: same as a main input change (it was
    // only used at the next switch). Backup removed → back to main. Main unchanged (else handled above).
    const oldBackup = existing.input?.backupUri || '';
    const rtBk = locked && !needRestart && this.muxRunning && oldBackup !== (normalized.input?.backupUri || '')
      ? this.serviceRuntime.get(id) : null;
    if (rtBk && rtBk.activeUri === oldBackup) {
      const target = normalized.input?.backupUri || normalized.input?.uri;
      rtBk.consecutiveCrashes = 0; rtBk.encLastError = null;
      if (this.pm.isRunning(`svc:${id}:audioenc`)) {
        this.logger.line(`svc:${id}`, `backup stream changed while playing it — restarting encoder on ${target}`);
        this._restartEncoderLatest(normalized.id, (svc) => svc.input.backupUri || svc.input.uri);
      } else {
        rtBk.activeUri = target;
        rtBk.encWasAlive = false;
        this.logger.line(`svc:${id}`, `backup stream changed while the encoder is down — next restart uses ${target}`);
      }
    }
    if (gainRestart) {
      const what = gainChanged ? `audio gain changed while ON AIR (${existing.audio?.gainDb ?? 0} → ${normalized.audio?.gainDb ?? 0} dB)`
        : driftChanged ? `drift compensation ${normalized.input?.driftComp === true ? 'enabled' : 'disabled'} while ON AIR`
        : `anti-dropout buffer set to ${normalized.input?.dropoutBufferSec || 0} s while ON AIR`;
      this.logger.line(`svc:${id}`, `${what} — restarting encoder only`);
      this._restartEncoderLatest(normalized.id, (svc, rt) => rt?.activeUri || svc.input.uri);
    }

    // Download slide if slsUrl changed
    const oldSlsUrl = existing.metadata?.slsUrl || '';
    const newSlsUrl = normalized.metadata?.slsUrl || '';
    if (newSlsUrl && newSlsUrl !== oldSlsUrl) {
      this.downloadSlideForService(normalized).catch((err) => {
        this.logger.line('sls', `immediate slide download failed: ${err.message}`);
      });
    }

    return normalized;
  }

  // In-place encoder restart with the service config as saved NOW. When a restart of this service is
  // already running (per-service switch lock), the new one waits for it: two quick saves (gain +3 then
  // +6 dB) left the encoder on the first value before, the second restart being skipped by the lock.
  // uriOf(svc, rt): stream to restart on. Gives up after 10 s (field kept in rt.pendingRestart).
  _restartEncoderLatest(id, uriOf, attempt = 0) {
    if (this._switchLocks.has(`switch:${id}`)) {
      if (attempt === 0) this.logger.line(`svc:${id}`, 'encoder restart queued after the one in progress');
      if (attempt < 40) { setTimeout(() => this._restartEncoderLatest(id, uriOf, attempt + 1), 250); return; }
      const rt = this.serviceRuntime.get(id);
      if (rt) rt.pendingRestart = [...new Set([...(rt.pendingRestart || []), 'gainDb'])];
      this.logger.line(`svc:${id}`, 'encoder restart not done (another one still running after 10 s): applied at the next restart', 'WARN');
      return;
    }
    const svc = this.preset.services.find((s) => s.id === id);
    if (!svc || !this.muxRunning || !this.pm.isRunning(`svc:${id}:audioenc`)) return;
    this._switchServiceUri(svc, uriOf(svc, this.serviceRuntime.get(id))).catch(() => { /* logged by _switchServiceUri */ });
  }

  // Manual restart of one service's encoder ON AIR (buttons "Restart on main / backup" of the service
  // dialog), with the saved config: the mux and the other services keep running. Crash count cleared.
  async restartService(id, stream) {
    const svc = this.preset.services.find((s) => s.id === id);
    if (!svc) throw new Error('Service not found');
    if (!this.muxRunning) throw new Error('Not ON AIR');
    if (svc.enabled === false) throw new Error('Service is OFF');
    const mode = String(svc.input?.mode || '').toUpperCase();
    if (mode === 'ZMQ' || mode === 'EDI') throw new Error('Direct input: no encoder to restart');
    const uri = stream === 'backup' ? svc.input?.backupUri : svc.input?.uri;
    if (!uri) throw new Error(stream === 'backup' ? 'No backup stream' : 'No main stream');
    if (this._switchLocks.has(`switch:${id}`)) throw new Error('A restart of this service is already running');
    const rt = this.serviceRuntime.get(id);
    if (rt) { rt.consecutiveCrashes = 0; rt.encLastError = null; }
    this.logger.line(`svc:${id}`, `manual restart on the ${stream === 'backup' ? 'backup' : 'main'} stream (${uri})`);
    await this._switchServiceUri(svc, uri);
  }

  addService(svc) {
    // ON AIR: the service is added OFF (enabled: false). It is not in the running .mux and every
    // ON AIR loop skips disabled services; the row ON/OFF button restarts the mux to put it on air.
    const addedOnAir = this.muxRunning;

    // Use PI code (hex, no 0x prefix) as service ID for readable MOT directory names
    const piHex = String(svc.identity?.pi || '').replace(/^0x/i, '').toUpperCase();
    const id = svc.id || (piHex.length === 4 ? piHex : nanoid(8));
    if (this.preset.services.some((s) => s.id === id)) {
      throw new Error('Service id already exists');
    }
    this._checkName(id, svc.identity);

    const newSvc = {
      id,
      enabled: !addedOnAir,
      identity: {
        pi: svc.identity?.pi || '0000',
        serviceIdHex: svc.identity?.serviceIdHex || `0x${svc.identity?.pi || '0000'}`,
        ps8: svc.identity?.ps8 || 'RADIO',
        ps16: svc.identity?.ps16 || null,
        languageHex: svc.identity?.languageHex || '0x0F',
        pty: Number.isInteger(svc.identity?.pty) ? svc.identity.pty : 10
      },
      dab: {
        bitrateKbps: ALLOWED_BITRATES_KBPS.includes(svc.dab?.bitrateKbps) ? svc.dab.bitrateKbps : DEFAULT_BITRATE_KBPS,
        protectionLevel: Number.isInteger(svc.dab?.protectionLevel) ? svc.dab.protectionLevel : 3,
        eepMode: svc.dab?.eepMode || 'A',
        padSize: Number.isInteger(svc.dab?.padSize) ? svc.dab.padSize : 58
      },
      input: {
        mode: svc.input?.mode || 'GSTREAMER',
        uri: svc.input?.uri || null,
        backupUri: svc.input?.backupUri || null,
        backupMode: svc.input?.backupMode || '',   // player of the backup stream ('' = same as main)
        zmqBuffer: Number.isInteger(svc.input?.zmqBuffer) ? svc.input.zmqBuffer : DEFAULT_ZMQ_BUFFER,
        zmqPrebuffering: Number.isInteger(svc.input?.zmqPrebuffering) ? svc.input.zmqPrebuffering : DEFAULT_ZMQ_PREBUFFER,
        encoderBufferMs: Number.isInteger(svc.input?.encoderBufferMs) ? svc.input.encoderBufferMs : 200,
        dropoutBufferSec: dropoutSec(svc.input?.dropoutBufferSec),   // anti-dropout buffer (web streams), 0 = off
        driftComp: svc.input?.driftComp === true,
        ediTransport: svc.input?.ediTransport === 'tcp' ? 'tcp' : 'udp'   // EDI direct input: UDP (default, old presets) or TCP
      },
      audio: {
        channels: Number.isInteger(svc.audio?.channels) ? svc.audio.channels : 2,
        sampleRateHz: Number.isInteger(svc.audio?.sampleRateHz) ? svc.audio.sampleRateHz : 48000,
        gainDb: typeof svc.audio?.gainDb === 'number' ? svc.audio.gainDb : 0,
        codec: svc.audio?.codec || 'HE-AAC v1 (SBR)'
      },
      pad: {
        enabled: true,
        fifoName: id.toUpperCase(),
        dlsFile: `${id.toUpperCase()}.dls`,
        slideDir: 'slide',
        motDir: `./data/mot/${id.toUpperCase()}`,
        sls: { enabled: svc.pad?.sls?.enabled !== false, logoPath: null }
      },
      network: {
        ediOutputTcp: {
          host: '127.0.0.1',
          port: svc.network?.ediOutputTcp?.port != null ? this._checkInputPort(svc.network.ediOutputTcp.port) : this._pickFreePort()
        }
      },
      // watchdog / metadata of the dialog kept (same checks / merge as setService), defaults otherwise
      watchdog: {
        enabled: typeof svc.watchdog?.enabled === 'boolean' ? svc.watchdog.enabled : true,
        silenceThresholdSec: Number.isInteger(svc.watchdog?.silenceThresholdSec) ? svc.watchdog.silenceThresholdSec : 10,
        warningThresholdSec: Number.isInteger(svc.watchdog?.warningThresholdSec) ? svc.watchdog.warningThresholdSec : 5,
        switchToBackupOnSilence: typeof svc.watchdog?.switchToBackupOnSilence === 'boolean' ? svc.watchdog.switchToBackupOnSilence : true,
        returnToMainAfterSec: Number.isInteger(svc.watchdog?.returnToMainAfterSec) ? svc.watchdog.returnToMainAfterSec : 60
      },
      metadata: {
        mode: 'NONE',
        intervalSec: 10,
        url: null,
        artistKey: 'artist',
        titleKey: 'title',
        slsKey: 'slide',
        defaultDls: '',
        slsUrl: null,
        slsBackColor: '',
        slsFontColor: '',
        defaultDlsAllowed: true,
        defaultSlsAllowed: true,
        dlsIncluded: false,
        ...(svc.metadata && typeof svc.metadata === 'object' ? svc.metadata : {})
      },
      ui: {
        order: this.preset.services.length + 1
      },
      dlplus: {
        enabled: typeof svc.dlplus?.enabled === 'boolean' ? svc.dlplus.enabled : true,   // DL+ choice of the dialog
        offsetMode: 'bytes',
        maxLen: 128
      }
    };

    const { errors, warnings, normalized } = validateService(newSvc, ALLOWED_BITRATES_KBPS);
    if (errors.length) throw new Error(errors.join(' '));
    this._checkSoundCard(normalized);
    this._checkLinkLsn(normalized, this.preset.services);
    if (warnings?.length) {
      warnings.forEach(w => this.logger.line('service', `${newSvc.id}: ${w}`, 'WARN'));
    }

    this.preset.services.push(normalized);
    this.serviceRuntime.set(normalized.id, {
      status: 'STOPPED',
      activeUri: normalized.input.uri,
      lastOkMainMs: 0,
      lastOkBackupMs: 0,
      lastSwitchMs: 0,
      failuresSinceMs: 0,
      lastMetaUpdateMs: 0,
      currentDls: '',
      currentSlsUrl: '',
      dlplusActive: false,
      warningSinceMs: 0
    });
    this._savePreset();

    // Download slide immediately if slsUrl is set
    if (normalized.metadata?.slsUrl) {
      this.downloadSlideForService(normalized).catch((err) => {
        this.logger.line('sls', `immediate slide download failed: ${err.message}`);
      });
    }

    return normalized;
  }

  deleteService(id) {
    const idx = this.preset.services.findIndex((s) => s.id === id);
    if (idx === -1) return;
    const svc = this.preset.services[idx];
    // ON AIR: only an OFF service (not in the running .mux, no encoder) can be deleted
    if (this.muxRunning && (svc.enabled !== false || this.pm.isRunning(`svc:${id}:audioenc`) || this.pm.isRunning(`svc:${id}:padenc`))) {
      throw new Error('Cannot delete a service that is ON while ON AIR — turn it OFF first');
    }

    // Clean up MOT directory (slides, DLS, fifo)
    try {
      const motDirAbs = this._resolveMotDir(svc);
      if (fs.existsSync(motDirAbs)) {
        fs.rmSync(motDirAbs, { recursive: true, force: true });
        this.logger.line(`svc:${id}`, `deleted MOT directory: ${motDirAbs}`);
      }
    } catch (err) {
      this.logger.line(`svc:${id}`, `failed to delete MOT directory: ${err.message}`);
    }

    this.preset.services.splice(idx, 1);
    this.serviceRuntime.delete(id);
    this._savePreset();
    if (this._pendingMux?.[id]) { delete this._pendingMux[id]; this._savePendingMux(); }
  }

  reorderServices(orderedIds) {
    // Reorder services based on array of IDs
    if (!Array.isArray(orderedIds)) {
      throw new Error('Order must be an array of service IDs');
    }
    if (this.muxRunning) return this._deferOrder(orderedIds);

    // Physically reorder the services array according to orderedIds
    const reordered = [];
    orderedIds.forEach((id, index) => {
      const svc = this.preset.services.find((s) => s.id === id);
      if (svc) {
        if (!svc.ui) svc.ui = {};
        svc.ui.order = index + 1;
        reordered.push(svc);
      }
    });

    // Replace services array with reordered array
    this.preset.services = reordered;
    this._savePreset();
    this.logger.line('preset', `services reordered: ${orderedIds.join(', ')}`);
  }

  // ON AIR: the order sets sub_1…sub_N (player, stats, levels map services by it), so the new one waits for
  // the multiplex restart in _pendingMux[id]['ui.order']. The on-air numbers are first made 1…N in their
  // current order (relative order, hence sub_N, unchanged) so that the waiting ones compare with them.
  _deferOrder(orderedIds) {
    const onAir = [...this.preset.services].sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0));
    if (onAir.some((s, i) => s.ui?.order !== i + 1)) {
      onAir.forEach((s, i) => { s.ui = { ...(s.ui || {}), order: i + 1 }; });
      this._savePreset();
    }
    orderedIds.forEach((id, i) => {
      const svc = this.preset.services.find((s) => s.id === id);
      if (!svc) return;
      const ch = this._pendingMux[id] || {};
      if (svc.ui.order === i + 1) delete ch['ui.order']; else ch['ui.order'] = i + 1;
      if (Object.keys(ch).length) this._pendingMux[id] = ch; else delete this._pendingMux[id];
    });
    this._savePendingMux();
    const moved = Object.values(this._pendingMux).some((ch) => 'ui.order' in ch);
    this.logger.line('preset', moved ? `new service order saved for the next multiplex restart: ${orderedIds.join(', ')}`
      : 'service order back to the one on air: nothing waiting');
  }

  // Two services on the same mux input port make odr-dabmux fail ("Could not bind").
  // Keep the port of the first one (multiplex order) and give the others a free port.
  _repairDuplicatePorts() {
    const seen = new Set();
    const sorted = [...(this.preset?.services || [])].sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0));
    let changed = 0;
    for (const s of sorted) {
      const port = s.network?.ediOutputTcp?.port;
      if (!seen.has(port)) { seen.add(port); continue; }
      const newPort = this._pickFreePort();
      s.network = { ...s.network, ediOutputTcp: { ...s.network?.ediOutputTcp, port: newPort } };
      seen.add(newPort);
      changed++;
      this.logger.line('service', `${s.id}: duplicate input port ${port} — reassigned to ${newPort}`, 'WARN');
    }
    if (changed) this._savePreset();
    return changed;
  }

  // Validate a service mux input port: integer 1024–65535, not used by another service.
  // Sound card source: one ALSA device for one service (a second encoder cannot open a USB card already
  // recording: "Device or resource busy"). Edit, add and import (the form checks it too).
  _checkSoundCard(svc) {
    if (String(svc?.input?.mode || '').toUpperCase() !== 'ALSA') return;
    const dev = String(svc.input?.uri || '').toLowerCase();
    const other = this.preset.services.find((s) => s.id !== svc.id && String(s.input?.mode || '').toUpperCase() === 'ALSA'
      && String(s.input?.uri || '').toLowerCase() === dev);
    if (other) throw new Error(`Sound card ${svc.input.uri} is already used by ${other.identity?.ps8 || other.id}`);
  }

  _checkInputPort(value, exceptId = null) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`Invalid input port: ${value} (1024–65535)`);
    }
    const other = this.preset.services.find((s) => s.id !== exceptId && s.network?.ediOutputTcp?.port === port);
    if (other) throw new Error(`Port ${port} is already used by ${other.identity?.ps8 || other.id}`);
    return port;
  }

  _pickFreePort() {
    // naive: pick next after max current
    const ports = this.preset.services.map((s) => s.network.ediOutputTcp.port);
    const max = ports.length ? Math.max(...ports) : 9000;
    return max + 1;
  }

  // CU of the SPI data service (packet mode, EEP-A) when activated with a built carousel — same rule as muxBuilder
  _spiCu() {
    const spi = this.settings?.spi;
    if (spi?.enabled !== true || !spi.file) return 0;
    return estimateCU([8, 16, 24, 32].includes(Number(spi.bitrate)) ? Number(spi.bitrate) : 16, [1, 2, 3, 4].includes(Number(spi.protection)) ? Number(spi.protection) : 3, 'A');
  }

  _resolveMotDir(svc) {
    const fifoName = svc.pad?.fifoName || svc.identity?.ps8 || svc.id;
    const motDir = svc.pad?.motDir || `mot/${fifoName}`;
    if (path.isAbsolute(motDir)) return motDir;
    const cleaned = motDir.replace(/^[./]*/, '');
    if (cleaned.startsWith('data/mot/')) {
      return path.resolve(this.dataDir, cleaned.slice('data/'.length));
    }
    if (cleaned.startsWith('mot/')) {
      return path.resolve(this.dataDir, cleaned);
    }
    return path.resolve(this.dataDir, 'mot', cleaned);
  }

  // Anti-dropout buffer (input.dropoutBufferSec, web streams): the FIFO odr-audioenc reads instead of the
  // stream, the buffer started (or kept) on `uri`; null = no buffer for this input (odr-audioenc reads it itself)
  _dropoutFifo(svc, uri, prefillSec) {
    const pi = (svc.identity?.pi || svc.id || 'service').toUpperCase().replace(/^0X/, '');
    return this.streamBuffers.prepare(svc, uri, {
      fifoPath: path.resolve(this.runtimeDir, `${pi}.pcm`),
      mtaPath: this._getMtaPath(svc),
      prefillSec
    });
  }

  // Metadata read from a URL / file / push describes the live programme; with an anti-dropout buffer the audio on
  // air is late by the buffer level: the text used is the one read that long ago (queue in rt.metaDelayQ).
  // No buffer → text unchanged. Stream (ICY) titles are delayed by the buffer itself (.mta file).
  _dropoutDelayed(svc, rt, text) {
    const d = this.streamBuffers.delayMs(svc.id);
    if (!d || !rt) { if (rt) rt.metaDelayQ = null; return text; }
    const q = rt.metaDelayQ || (rt.metaDelayQ = []);
    const now = Date.now();
    if (!q.length || q[q.length - 1].text !== text) q.push({ at: now, text });
    let on = 0;
    for (let i = 0; i < q.length; i++) if (q[i].at <= now - d) on = i;
    if (on > 0) q.splice(0, on);
    if (q.length > 100) q.splice(1, q.length - 100);
    return q[0].text;
  }

  _getMtaPath(svc) {
    const pi = (svc.identity?.pi || svc.id || 'service').toUpperCase().replace(/^0X/, '');
    return path.resolve(this.runtimeDir, `${pi}.mta`);
  }

  /**
   * Get absolute path to DLS runtime file for a service.
   * Returns: data/runtime/<PI>.dls
   */
  _getDlsRuntimePath(svc) {
    const pi = (svc.identity?.pi || svc.id || 'service').toUpperCase().replace(/^0X/, '');
    return path.resolve(this.runtimeDir, `${pi}.dls`);
  }

  /**
   * Write DLS file with optional DL+ support.
   * If DL+ is enabled, parses "Artist - Title" and generates DL+ tags.
   * Otherwise, writes plain DLS text.
   */
  // tags = { artist, title } for a free DLS text (JSON 'DLS key'): DL+ tags where they appear in it
  _writeDlsFile(svc, dlsValue, tags = null) {
    const dlsPath = this._getDlsRuntimePath(svc);
    const dlplusEnabled = svc.dlplus?.enabled !== false;

    let content = dlsValue || '';

    let dlplusActive = false;
    let dlplusTags = null;   // { artist, title } really tagged in a free text (shown by the UI), null otherwise
    if (dlplusEnabled && content && tags) {
      const found = {};
      const withTags = buildDlPlusForText({
        text: content,
        artist: tags.artist,
        title: tags.title,
        offsetMode: svc.dlplus?.offsetMode || 'bytes',
        maxPayloadLen: svc.dlplus?.maxLen || 128,
        found
      });
      if (withTags) { content = withTags; dlplusActive = true; dlplusTags = found; }   // else plain DLS
    } else if (dlplusEnabled && content) {
      // Parse "Artist - Title" format
      const { artist, title } = parseNowPlaying(content);

      if (artist && title) {
        // Generate DL+ content with tags (without homepage URL)
        content = buildDlPlusFileContent({
          artist,
          title,
          url: '',  // Homepage URL removed per user request
          offsetMode: svc.dlplus?.offsetMode || 'bytes',
          maxPayloadLen: svc.dlplus?.maxLen || 128
        });
        dlplusActive = true;
      }
      // If parsing failed (no artist/title), fall back to plain DLS
    }

    // Update runtime DL+ status
    const rt = this.serviceRuntime.get(svc.id);
    if (rt) { rt.dlplusActive = dlplusActive; rt.dlplusTags = dlplusTags; }

    // Write file atomically only if changed
    try {
      writeTextFileAtomicIfChanged(dlsPath, content);
    } catch (err) {
      this.logger.line('dls', `Failed to write DLS file ${dlsPath}: ${err.message}`, 'ERROR');
    }
  }

  _extractXmlValue(xml, key) {
    if (!xml || !key) return '';
    const escKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escKey}>(?:<!\\[CDATA\\[)?([^<]*)(?:\\]\\]>)?<\\/${escKey}>`, 'i');
    const match = xml.match(re);
    return match ? String(match[1] || '').trim() : '';
  }

  async _fetchText(url, timeoutMs = 2500) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return '';
      // Server-Sent Events feeds (text/event-stream, e.g. lorfm.com/ws/metas) never end: read up to
      // the first event carrying data and return that data (the JSON), then close the connection
      if (/text\/event-stream/i.test(res.headers.get('content-type') || '')) {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true }).replace(/\r/g, '');
            const events = buf.split('\n\n');
            for (const ev of events.slice(0, -1)) {   // complete events only
              const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
              if (data.length && data.join('').trim()) return data.join('\n');
            }
          }
        } finally {
          reader.cancel().catch(() => {});
        }
        return '';
      }
      return await res.text();
    } catch {
      return '';
    } finally {
      clearTimeout(t);
    }
  }

  // svc / what ('logo', 'cover (JSON)'…): named in the failure line; the address itself (often endless) is DEBUG only
  async _downloadImage(url, destPath, svc, what, timeoutMs = 5000) {
    const failed = (reason, level) => {
      let host = '';
      try { host = ` (${new URL(url).host})`; } catch { /* not an address */ }
      this._logMeta(svc, 'err', `${what} download failed: ${reason}${host}`, level);
      this._logMeta(svc, 'sls', `${what} address: ${url.slice(0, 500)}`, 'DEBUG');
    };
    // Handle data: URLs (base64-encoded images from the frontend)
    const dataMatch = url.match(/^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i);
    if (dataMatch) {
      try {
        const buf = Buffer.from(dataMatch[2], 'base64');
        fs.writeFileSync(destPath, buf);
        return true;
      } catch (err) {
        this.logger.line('sls', `data: URL decode error: ${err.message}`, 'ERROR');
        return false;
      }
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) {
        // a '?' that belongs to the file name, given unencoded by the metadata API (croonerradio.fr:
        // "o_que_sera?__tu_verras_.jpg" = 404, "%3F" = 200): one more try with it encoded. Only after a
        // 404, so a real query string that works is never changed; no '?' left = no further retry.
        if (res.status === 404 && url.includes('?') && /^https?:/i.test(url)) {
          clearTimeout(t);
          return await this._downloadImage(url.replace(/\?/g, '%3F'), destPath, svc, what, timeoutMs);
        }
        failed(`HTTP ${res.status}`, 'WARN');
        return false;
      }
      // size limit while reading (a cover / logo is a few hundred kB): a huge or endless answer from a
      // metadata API must not fill the memory (Raspberry Pi)
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared > MAX_IMAGE_BYTES) throw new Error(`image too large (${Math.round(declared / 1048576)} MB, max ${MAX_IMAGE_BYTES / 1048576} MB)`);
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > MAX_IMAGE_BYTES) { ctrl.abort(); throw new Error(`image too large (max ${MAX_IMAGE_BYTES / 1048576} MB)`); }
        chunks.push(chunk);
      }
      fs.writeFileSync(destPath, Buffer.concat(chunks));
      return true;
    } catch (err) {
      failed(err.name === 'AbortError' ? `no answer within ${timeoutMs / 1000} s` : err.cause?.code || err.message, 'ERROR');
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  async testDlsUrl(url, timeoutMs = 2500) {
    if (!url) return { ok: false, text: '' };
    const text = await this._fetchText(url, timeoutMs);
    const line = text.split('\n')[0]?.trim() || '';
    return { ok: Boolean(line), text: line };
  }

  async testSlsUrl(url, timeoutMs = 4000) {
    if (!url) return { ok: false, error: 'URL required' };
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const contentType = res.headers.get('content-type') || 'image/jpeg';
      if (contentType.includes('svg')) return { ok: false, error: 'SVG is not supported by odr-padenc (JPEG / PNG only)' };
      const arr = await res.arrayBuffer();
      const bytes = arr.byteLength;
      if (bytes > 500 * 1024) return { ok: false, error: `Image too large: ${Math.round(bytes / 1024)} KB (max 500 KB)` };
      const b64 = Buffer.from(arr).toString('base64');
      return { ok: true, dataUrl: `data:${contentType};base64,${b64}`, contentType, bytes };
    } catch (err) {
      return { ok: false, error: err.name === 'AbortError' ? 'Timeout (4s)' : String(err.message || err) };
    } finally {
      clearTimeout(t);
    }
  }

  _getCodecArgs(codec) {
    const label = String(codec || 'HE-AAC v1 (SBR)').toUpperCase();
    if (label.includes('AAC-LC')) return [];
    if (label.includes('V2') || label.includes('PS')) return ['--ps'];
    return ['--sbr'];
  }

  _copyDefaultSls(slideDir) {
    // If logo.jpg already exists (created via downloadSlideForService), do nothing
    const logoJpg = path.resolve(slideDir, 'logo.jpg');
    if (fs.existsSync(logoJpg)) return;

    // Otherwise, look for logo.png or logo.webp and convert to logo.jpg
    const candidates = [
      path.resolve(slideDir, 'logo.png'),
      path.resolve(slideDir, 'logo.webp')
    ];
    const logo = candidates.find((p) => fs.existsSync(p));
    if (!logo) return;
    try {
      this._convertToSlide(logo, logoJpg);
    } catch {
      // fallback: direct copy
      try { fs.copyFileSync(logo, logoJpg); } catch { /* ignore */ }
    }
  }

  /**
   * Convert any image to JPEG 320x240 using ImageMagick.
   * odr-padenc works best with JPEG slides at 320x240.
   */
  // Track cover → slide/cover.jpg (converted beside it in mot/<PI>/, then renamed). An identical picture
  // (same image under a new address, a re-read, Validate) leaves cover.jpg untouched: a rewrite gives a new
  // on-air version (file name / MOT TransportId) and receivers restart a 10-30 s download (small PAD).
  _writeCover(srcPath, coverPath, motDirAbs) {
    const newPath = path.resolve(motDirAbs, 'cover_new.jpg');
    if (!this._convertToSlide(srcPath, newPath)) return false;
    try {
      if (safeExists(coverPath) && fs.readFileSync(coverPath).equals(fs.readFileSync(newPath))) fs.unlinkSync(newPath);
      else fs.renameSync(newPath, coverPath);
      return true;
    } catch (err) {
      this.logger.line('sls', `cover write error: ${err.message}`, 'ERROR');
      try { fs.unlinkSync(newPath); } catch { /* none */ }
      return false;
    }
  }

  _convertToSlide(srcPath, destPath) {
    if (!this._imgBinLogged) {
      try {
        const out = execFileSync('which', ['convert'], { encoding: 'utf8', timeout: 2000 }).trim();
        this.logger.line('img', `ImageMagick binary: ${out}`);
      } catch {
        this.logger.line('img', 'ImageMagick binary: NOT FOUND', 'ERROR');
      }
      this._imgBinLogged = true;
    }
    try {
      // 320x240 JPEG, side bands in the picture's own edge colours (slideImage.js)
      convertSlideImage(srcPath, destPath);
      return true;
    } catch (err) {
      this.logger.line('sls', `convert error: ${err.message}`, 'ERROR');
      return false;
    }
  }

  /**
   * Download and convert SLS image for a service (can be called outside ON AIR).
   * Returns true if a slide was saved.
   */
  // Metadata pushed by the playout (/api/push/:id), service in metadata mode 'PUSH'. A push describes the
  // item now on air (fields: normalizePushFields); applied at the next metadata tick (≤ 1 s).
  pushMetadata(id, fields) {
    const svc = this.preset.services.find((s) => s.id === id);
    if (!svc) throw Object.assign(new Error('Service not found'), { status: 404 });
    if (String(svc.metadata?.mode || '').toUpperCase() !== 'PUSH') {
      throw Object.assign(new Error('This service does not take pushed metadata: choose "Push (API)" as titles source in its Metadata tab'), { status: 409 });
    }
    const item = { ...fields, start: new Date().toISOString() };
    this._pushedMeta.set(id, item);
    this._pushedCovers.delete(id);   // a new item: the previous cover file no longer applies
    const rt = this.serviceRuntime.get(id);
    if (rt) rt.lastMetaUpdateMs = 0;
    this._logMeta(svc, 'push', `item received: "${[item.artist, item.title].filter(Boolean).join(' - ') || item.dls}"${item.cover ? ' + cover URL' : ''}`);
    return item;
  }

  // Cover file for the item pushed last (JPEG / PNG / WebP bytes, checked by the route)
  pushCover(id, buf) {
    const svc = this.preset.services.find((s) => s.id === id);
    if (!svc) throw Object.assign(new Error('Service not found'), { status: 404 });
    if (String(svc.metadata?.mode || '').toUpperCase() !== 'PUSH') {
      throw Object.assign(new Error('This service does not take pushed metadata: choose "Push (API)" as titles source in its Metadata tab'), { status: 409 });
    }
    const item = this._pushedMeta.get(id);
    if (!item) throw Object.assign(new Error('Push the item (artist / title) before its cover'), { status: 409 });
    const token = `push:${++this._pushSeq}`;
    this._pushedCovers.set(id, { token, buf });
    item.cover = token;
    const rt = this.serviceRuntime.get(id);
    if (rt) rt.lastMetaUpdateMs = 0;
    this._logMeta(svc, 'push', `cover file received (${Math.round(buf.length / 1024)} kB)`);
    return token;
  }

  async downloadSlideForService(svc) {
    const slsUrl = String(svc.metadata?.slsUrl || '').trim();
    if (!slsUrl) return false;

    // Reject SVG
    if (/^data:image\/svg/i.test(slsUrl) || /\.svg(\?.*)?$/i.test(slsUrl)) {
      this.logger.line('sls', `SVG not supported by odr-padenc: ${slsUrl.slice(0, 80)}`);
      return false;
    }

    const motDirAbs = this._resolveMotDir(svc);
    const slideDir = path.resolve(motDirAbs, svc.pad?.slideDir || 'slide');
    ensureDir(motDirAbs);
    ensureDir(slideDir);

    // Download to a temp file first, then convert to logo.jpg (permanent station logo)
    this._logMeta(svc, 'sls', `download logo: ${slsUrl.slice(0, 120)}`);
    const tmpPath = path.resolve(slideDir, 'logo_tmp');
    const ok = await this._downloadImage(slsUrl, tmpPath, svc, 'logo');
    if (!ok) return false;   // logged by _downloadImage

    const destPath = path.resolve(slideDir, 'logo.jpg');
    const converted = this._convertToSlide(tmpPath, destPath);

    // Clean up temp file
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }

    this._logMeta(svc, 'img', converted ? `resize OK -> ${destPath}` : `resize FAIL -> ${destPath}`, converted ? undefined : 'WARN');
    return converted;
  }

  _startMetadataLoop() {
    if (this.metadataTimer) return;
    this.metadataTimer = setInterval(() => {
      this._updateMetadata().catch((err) => {
        this.logger.line('metadata', `update error: ${String(err?.message || err)}`);
      });
    }, 1000);
  }

  _stopMetadataLoop() {
    if (this.metadataTimer) {
      clearInterval(this.metadataTimer);
      this.metadataTimer = null;
    }
  }

  async _updateMetadata() {
    if (!this.muxRunning) return;
    const now = Date.now();
    for (const svc of this.preset.services.filter((s) => s.enabled)) {
      // ZMQ/EDI direct inputs: DLS / DL+ / slides come from the remote encoder (no padenc here)
      if (['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase())) continue;
      const rt = this.serviceRuntime.get(svc.id);
      if (!rt) continue;
      // 'Refresh (sec)' is the polling period of a remote URL (JSON / XML / FILE). STREAM reads the
      // local ICY file and NONE a fixed text: short fixed period, whatever the hidden JSON setting.
      const mode = String(svc.metadata?.mode || 'NONE').toUpperCase();
      const intervalSec = ['JSON', 'XML', 'FILE'].includes(mode) ? Number(svc.metadata?.intervalSec ?? 10) : META_LOCAL_INTERVAL_SEC;
      const intervalMs = Math.max(1, intervalSec) * 1000;
      if (rt.lastMetaUpdateMs && now - rt.lastMetaUpdateMs < intervalMs) {
        // logo every N s during a cover: on-air dir checked each second (readdir + stat, copies only on change)
        // (and the logos taking turns with no cover, 'Time between logos')
        if (Number(svc.metadata?.logoEverySec ?? LOGO_EVERY_DEFAULT_SEC) > 0 || logoRotateSecOf(svc) > 0) this._syncAirSlides(svc);
        continue;
      }
      rt.lastMetaUpdateMs = now;
      await this._updateServiceMetadata(svc, rt);
    }
  }

  /**
   * 'Stream (ICY)' + 'Cover from the web': cover of the ICY "Artist - Title" found on iTunes, else Deezer
   * (coverLookup.js: artist and title must match, else no cover = logo). Runs in the background: the
   * metadata loop never waits for the web. The previous song's cover leaves as soon as the title
   * changes; the new one goes on air when found (same 320x240 conversion and logo rotation as the
   * JSON covers). Unreachable services: retried after 60 s.
   */
  _streamWebCover(svc, rt, motDirAbs, slideDir, icyTitle) {
    const key = cleanDlsText(icyTitle || '');
    const now = Date.now();
    const coverPath = path.resolve(slideDir, 'cover.jpg');
    rt.webCoverWanted = key;
    if (key !== rt.webCoverKey && safeExists(coverPath)) {
      try { fs.unlinkSync(coverPath); } catch { /* ignore */ }
    }
    if (rt.webCoverBusy) return;   // one search at a time; a newer title is picked at the next tick
    if (key === rt.webCoverKey && !(rt.webCoverRetryAt && now >= rt.webCoverRetryAt)) return;
    rt.webCoverKey = key;
    rt.webCoverRetryAt = 0;
    const parts = splitArtistTitle(key);
    if (!parts) return;   // no "Artist - Title" (station name, ads…): logo
    rt.webCoverBusy = true;
    (async () => {
      const r = await lookupCover(parts.artist, parts.title);
      if (r.error) {
        rt.webCoverRetryAt = Date.now() + 60000;
        this._logMeta(svc, 'sls', `web cover: search failed (${r.error}), retry in 60 s`, 'WARN');
        return;
      }
      if (!r.url) { this._logMeta(svc, 'sls', `web cover: none found for "${key}"`); return; }
      if (rt.webCoverWanted !== key || !this.muxRunning) return;
      const tmpPath = path.resolve(motDirAbs, 'webcover_tmp');
      const ok = await this._downloadImage(r.url, tmpPath, svc, 'cover (web)');
      // still the same song (sync check + sync conversion: no newer title in between)
      const converted = ok && rt.webCoverWanted === key && this._writeCover(tmpPath, coverPath, motDirAbs);
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      if (converted) {
        this._logMeta(svc, 'sls', `web cover (${r.source}) for "${key}"`);
        this._syncAirSlides(svc);
      } else if (!ok) {
        rt.webCoverRetryAt = Date.now() + 60000;
      }
    })().catch((err) => this._logMeta(svc, 'err', `web cover: ${String(err?.message || err)}`, 'WARN'))
      .finally(() => { rt.webCoverBusy = false; });
  }

  /**
   * On-air slide directory given to odr-padenc: mot/<PI>/air.
   * odr-padenc sends every image of its directory in turn, with no priority. While the current
   * track has a cover (JSON mode → slide/cover.jpg) only the cover is put on air, so receivers keep
   * showing it; otherwise the station logos (slide/ minus cover.jpg) rotate as before.
   * slide/ stays the source of truth (UI, uploads, exports). Copies go through a temp file outside
   * the air dir + rename (odr-padenc reads every file there). Returns the directory for -d; on any
   * error, slide/ itself (previous behaviour).
   */
  /**
   * Which slides go on air. No cover: every logo of slide/. Track cover: the cover alone, except
   * that with metadata.logoEverySec > 0 one logo (in turn) replaces it every N seconds, just long
   * enough to be sent once (size / PAD throughput + margin). A new cover always goes first and
   * restarts the count, so a logo never cuts a cover that has just arrived.
   */
  _airChoice(svc, slideDir, src) {
    // logo.jpg first, then logo_1, logo_2 … logo_10 in numeric order
    const logos = src.filter((f) => f !== 'cover.jpg').sort((a, b) => (a === 'logo.jpg' ? -1 : b === 'logo.jpg' ? 1 : a.localeCompare(b, undefined, { numeric: true })));
    if (!src.includes('cover.jpg')) {
      // PUSH: item just received without a cover, its cover file may follow: no logo yet (≤ PUSH_COVER_WAIT_MS;
      // the next metadata tick, 5 s later in this mode, puts the logo on air if no cover came)
      const pushed = String(svc.metadata?.mode || '').toUpperCase() === 'PUSH' ? this._pushedMeta.get(svc.id) : null;
      if (pushed && !pushed.cover && Date.now() - Date.parse(pushed.start) < PUSH_COVER_WAIT_MS) return [];
      const rotate = logoRotateSecOf(svc);
      const rtl = this.serviceRuntime.get(svc.id);
      if (!rotate || logos.length < 2 || !rtl) return logos;
      // one logo at a time: the current one stays N s (at least its send time), then the next in turn
      const now = Date.now();
      if (logos.includes(rtl.rotLogoName) && now < (rtl.rotLogoUntilMs || 0)) return [rtl.rotLogoName];
      const i = logos.indexOf(rtl.rotLogoName);
      rtl.rotLogoName = logos[(i + 1) % logos.length];
      rtl.rotLogoUntilMs = now + Math.max(rotate * 1000, slideSendMs(svc, path.join(slideDir, rtl.rotLogoName)));
      return [rtl.rotLogoName];
    }
    const rt = this.serviceRuntime.get(svc.id);
    const every = Number(svc.metadata?.logoEverySec ?? LOGO_EVERY_DEFAULT_SEC) || 0;   // explicit 0 = cover only
    if (!rt || every <= 0 || !logos.length) return ['cover.jpg'];
    const now = Date.now();
    const coverMtime = fs.statSync(path.join(slideDir, 'cover.jpg')).mtimeMs;
    if (rt.airCoverMtime !== coverMtime) {          // new cover (new track): cover first, count restarts
      rt.airCoverMtime = coverMtime;
      rt.airLogoPhaseStartMs = now;
      rt.airLogoPhaseUntilMs = 0;
      return ['cover.jpg'];
    }
    if (rt.airLogoPhaseUntilMs && now < rt.airLogoPhaseUntilMs) return [rt.airLogoName];
    if (now - (rt.airLogoPhaseStartMs || 0) >= every * 1000) {
      rt.airLogoIdx = ((rt.airLogoIdx ?? -1) + 1) % logos.length;
      rt.airLogoName = logos[rt.airLogoIdx];
      rt.airLogoPhaseStartMs = now;
      rt.airLogoPhaseUntilMs = now + slideSendMs(svc, path.join(slideDir, rt.airLogoName));
      return [rt.airLogoName];
    }
    return ['cover.jpg'];
  }

  _syncAirSlides(svc) {
    const motDirAbs = this._resolveMotDir(svc);
    const slideDir = path.resolve(motDirAbs, svc.pad?.slideDir || 'slide');
    const airDir = path.resolve(motDirAbs, 'air');
    try {
      ensureDir(airDir);
      // Slideshow disabled (pad.sls.enabled === false): empty air dir, odr-padenc sends DLS / DL+ only
      const slideshowOff = svc.pad?.sls?.enabled === false;
      const isImg = (f) => /\.(jpe?g|png|webp)$/i.test(f);
      const src = slideshowOff ? [] : fs.readdirSync(slideDir).filter((f) => isImg(f) && fs.statSync(path.join(slideDir, f)).isFile());
      const want = slideshowOff ? [] : this._airChoice(svc, slideDir, src);
      // One file name per version (cover__v<mtime><size>.jpg): odr-padenc fingerprints a file when it scans
      // the dir (name, size, mtime → MOT TransportId) but reads it later. A cover.jpg replaced in between
      // went out with the TransportId of the previous cover, and receivers mixed the segments of both
      // images (garbled slides). Now a replaced version is a new file: the old one is deleted, so
      // odr-padenc skips it (a missing file is skipped, never fatal) and sends the new one with its own id.
      const airName = (f, st) => {
        const ext = path.extname(f);
        return `${path.basename(f, ext)}__v${slideVersion(st)}${ext}`;
      };
      const names = [];
      const versions = {};   // slide/ name -> version, for the page (picture kept by the browser until it changes)
      for (const f of want) {
        const from = path.join(slideDir, f);
        const st = fs.statSync(from);
        const name = airName(f, st);
        names.push(name);
        versions[f] = slideVersion(st);
        const to = path.join(airDir, name);
        if (fs.existsSync(to)) continue;
        const tmp = path.join(motDirAbs, `.air_${f}`);
        fs.copyFileSync(from, tmp);
        fs.renameSync(tmp, to);
      }
      for (const f of fs.readdirSync(airDir)) {
        if (!names.includes(f)) { try { fs.unlinkSync(path.join(airDir, f)); } catch { /* ignore */ } }
      }
      const rt = this.serviceRuntime.get(svc.id);
      if (rt) { rt.airSlides = want; rt.airSlideVersions = versions; }   // what odr-padenc sends now (UI hint)
      return airDir;
    } catch (err) {
      this.logger.line(`svc:${svc.id}`, `on-air slides sync failed, using slide/: ${err.message}`, 'WARN');
      return slideDir;
    }
  }

  async _updateServiceMetadata(svc, rt) {
    const mode = String(svc.metadata?.mode || 'NONE').toUpperCase();

    const motDirAbs = this._resolveMotDir(svc);
    const slideDir = path.resolve(motDirAbs, svc.pad?.slideDir || 'slide');
    ensureDir(motDirAbs);
    ensureDir(slideDir);

    let dlsValue = '';
    let dlsTags = null;   // { artist, title } when dlsValue is a free text (JSON 'DLS key')
    let slsUrl = '';
    const defaultDlsAllowed = svc.metadata?.defaultDlsAllowed !== false;
    const defaultSlsAllowed = svc.metadata?.defaultSlsAllowed !== false;

    // 'Stream (ICY)' with 'Cover from the web' (metadata.coverLookup 'web', off by default): cover.jpg is managed
    // by _streamWebCover()
    const webCover = mode === 'STREAM' && svc.metadata?.coverLookup === 'web';

    // Cleanup cover.jpg when mode is not JSON
    if (mode !== 'JSON' && mode !== 'PUSH' && !webCover) {
      rt.webCoverKey = undefined;   // option turned on again later: search the current song again
      const coverPath = path.resolve(slideDir, 'cover.jpg');
      if (safeExists(coverPath)) {
        try { fs.unlinkSync(coverPath); } catch { /* ignore */ }
        this._logMeta(svc, 'cleanup', `removed cover.jpg (mode=${mode})`);
      }
    }

    // DLS metadata extraction per mode
    // result of this update, for the 'On air now' panel (rt.metaStatus, UI only)
    let metaStatus = { ok: true, msg: mode.toLowerCase() };
    if (mode === 'NONE') {
      // Manual mode: the DLS text entered by the user, unless 'Show default DLS' is No
      dlsValue = defaultDlsAllowed ? (svc.metadata?.defaultDls || '') : '';
      metaStatus = { ok: true, msg: dlsValue ? 'manual text' : 'manual text switched off' };
    } else if (mode === 'STREAM') {
      const mtaPath = this._getMtaPath(svc);
      if (fs.existsSync(mtaPath)) {
        const line = fs.readFileSync(mtaPath, 'utf8').split('\n')[0] || '';
        dlsValue = stripTitleJunk(line);   // junk codes some stations append ("… +l [7l3B]") left off the DLS
      }
      metaStatus = { ok: true, msg: dlsValue ? 'title from the stream (ICY)' : 'no title in the stream → default text' };
      if (webCover) this._streamWebCover(svc, rt, motDirAbs, slideDir, dlsValue);
      if (!dlsValue && defaultDlsAllowed) dlsValue = svc.metadata?.defaultDls || '';
    } else if (mode === 'FILE') {
      const src = String(svc.metadata?.url || '');
      if (src.startsWith('http://') || src.startsWith('https://')) {
        dlsValue = (await this._fetchText(src)).trim();
      } else if (src) {
        if (fs.existsSync(src)) {
          dlsValue = fs.readFileSync(src, 'utf8').split('\n')[0]?.trim() || '';
        }
      }
      dlsValue = this._dropoutDelayed(svc, rt, dlsValue);
      if (!dlsValue && defaultDlsAllowed) dlsValue = svc.metadata?.defaultDls || '';
    } else if (mode === 'JSON' || mode === 'PUSH') {
      // PUSH: same path, the item comes from the last push of the playout instead of a URL
      const push = mode === 'PUSH';
      const mk = push ? PUSH_META_KEYS : (svc.metadata || {});
      const url = push ? '' : String(svc.metadata?.url || '');
      const pushed = push ? this._pushedMeta.get(svc.id) : null;
      metaStatus = { ok: false, msg: push ? 'waiting for the playout (nothing pushed yet)' : 'no JSON URL' };
      if (url || pushed) {
        // 'fetch URL OK' (DEBUG) is no longer written at every tick: it filled the log (one line per service / 10 s)
        // if (!push) this._logMeta(svc, 'json', 'fetch URL OK', 'DEBUG');
        const text = this._dropoutDelayed(svc, rt, push ? JSON.stringify(pushed) : await this._fetchText(url, META_JSON_TIMEOUT_MS));
        if (!text) {
          this._logMeta(svc, 'err', 'empty response from URL', 'WARN');
          rt.jsonLogSummary = null;   // the next answer is logged again
          metaStatus = { ok: false, msg: 'no answer from the JSON URL (or empty)' };
        } else {
          try {
            const data = parseJsonFeed(text);   // JSON, or JSONP 'callback({...})' unwrapped
            // list announcing the next item ahead (start in the future): keys moved to the item on air now
            const k = onAirItemKeys(data, { artistKey: mk.artistKey || 'artist', titleKey: mk.titleKey || 'title', slsKey: mk.slsKey || 'slide',
              dlsKey: mk.dlsKey || '', typeKey: mk.typeKey, durationKey: mk.durationKey, startKey: mk.startKey });
            const { artistKey, titleKey, slsKey } = k;
            // HTML entities left by some APIs ('Simon &amp; Garfunkel') decoded; cover URLs untouched
            const artist = decodeHtmlEntities(resolveFirst(data, artistKey));
            const title = decodeHtmlEntities(resolveFirst(data, titleKey));
            // 'DLS key' (optional): the text of the feed goes on air as it is, artist / title only place the
            // DL+ tags in it; empty key or empty text = "Artist - Title" (previous behaviour)
            const dlsKey = k.dlsKey;
            const freeDls = dlsKey ? decodeHtmlEntities(resolveFirst(data, dlsKey)) : '';
            dlsValue = freeDls || [artist, title].filter(Boolean).join(' - ');
            if (freeDls) dlsTags = { artist: cleanDlsText(artist), title: cleanDlsText(title) };
            let coverUrl = resolveFirst(data, slsKey);
            // 'Cover from the web' (metadata.coverLookup 'web'): no cover in the JSON → iTunes, then Deezer with
            // the artist / title of the JSON (cached per song; both unreachable → no new search for 60 s)
            let coverFrom = '';
            if (!coverUrl && svc.metadata?.coverLookup === 'web' && artist && title && !(rt.webCoverRetryAt > Date.now())) {
              const r = await lookupCover(String(artist), String(title));
              if (r.error) {
                rt.webCoverRetryAt = Date.now() + 60000;
                this._logMeta(svc, 'sls', `web cover: search failed (${r.error}), retry in 60 s`, 'WARN');
              } else if (r.url) {
                coverUrl = r.url;
                coverFrom = r.source === 'deezer' ? ' (Deezer)' : ' (iTunes)';
              }
            }
            // written only when the result changes (was every tick: ~2 MB a day per JSON service, errors left the Log panel)
            const jsonSummary = `${dlsKey ? `dls=${freeDls ? 'OK' : 'none'} ` : ''}artist=${artist ? 'OK' : 'none'} title=${title ? 'OK' : 'none'} cover=${coverUrl ? `yes${coverFrom}` : 'none'}`;
            if (rt.jsonLogSummary !== jsonSummary) { rt.jsonLogSummary = jsonSummary; this._logMeta(svc, 'json', jsonSummary); }
            metaStatus = { ok: Boolean(freeDls || artist || title), msg: `${push ? 'Pushed' : 'JSON'}: ${dlsKey && !push ? `DLS ${freeDls ? '✓' : '✗'} · ` : ''}artist ${artist ? '✓' : '✗'} · title ${title ? '✓' : '✗'} · cover ${coverUrl ? `✓${coverFrom}` : '✗'}` };
            // Track over (ad / jingle while the API still returns the last song): logo + default text
            if (dlsValue) {
              if (rt.trackKey !== dlsValue) { rt.trackKey = dlsValue; rt.trackFirstSeenMs = Date.now(); rt.trackOverLogged = false; }
              // configured keys first, else the usual fields next to the title (start, duration, type)
              const near = (key, kind) => (key ? resolveFirst(data, key) : findNearTitle(data, titleKey, kind));
              const itemType = classifyItemType(near(k.typeKey, 'type'));
              const durNear = k.durationKey ? null : findNearTitle(data, titleKey, 'duration', true);
              const durationMs = k.durationKey
                ? parseDurationMs(resolveFirst(data, k.durationKey), durationUnitOf(String(k.durationKey).split('|').find((c) => resolveFirst(data, c) !== '')))
                : parseDurationMs(durNear?.value, durationUnitOf(durNear?.key));
              const end = trackEndMs({
                startMs: parseTimeMs(near(k.startKey, 'start')),
                durationMs,
                firstSeenMs: rt.trackFirstSeenMs,
                maxMin: svc.metadata?.trackMaxMin ?? 8,
                itemType,
              });
              // anti-dropout buffer: the item on air started this much later than the feed says
              if (end != null && Date.now() - this.streamBuffers.delayMs(svc.id) > end) {
                const why = durationMs != null ? 'duration elapsed' : itemType === 'ad' ? 'ad / jingle' : `song longer than ${svc.metadata?.trackMaxMin ?? 8} min`;
                if (!rt.trackOverLogged) {
                  rt.trackOverLogged = true;
                  this._logMeta(svc, 'json', `item over (${why}): "${dlsValue}" → logo and default DLS until the next item`);
                }
                metaStatus = { ok: true, msg: `item over (${why}) → logo and default text until the next item` };
                dlsValue = '';
                dlsTags = null;
                coverUrl = '';
              }
            }
            if (coverUrl) {
              slsUrl = coverUrl;
              // Re-download when URL changes OR when DLS changes (same URL, new song)
              // compared as it goes on air (rt.currentDls holds the cleaned text): a repaired title is not a new track
              const dlsChanged = dlsValue && cleanDlsText(dlsValue) !== rt.currentDls;
              if (coverUrl !== rt.currentSlsUrl || dlsChanged) {
                this._logMeta(svc, 'sls', `download cover${dlsChanged ? ' (new track)' : ''}`, 'DEBUG');
                const tmpPath = path.resolve(slideDir, 'cover_tmp');
                // pushed cover file ('push:<n>'): written from memory, never downloaded
                const pushedImg = push && coverUrl.startsWith('push:') ? this._pushedCovers.get(svc.id) : null;
                const ok = coverUrl.startsWith('push:')
                  ? Boolean(pushedImg && pushedImg.token === coverUrl && (() => { try { fs.writeFileSync(tmpPath, pushedImg.buf); return true; } catch { return false; } })())
                  : await this._downloadImage(coverUrl, tmpPath, svc, `cover (${coverFrom ? 'web' : push ? 'push' : 'JSON'})`);
                let converted = false;
                if (ok) {
                  const coverDest = path.resolve(slideDir, 'cover.jpg');
                  converted = this._writeCover(tmpPath, coverDest, motDirAbs);
                  this._logMeta(svc, 'img', converted ? 'resize OK' : 'resize FAIL', converted ? undefined : 'WARN');
                } else if (coverUrl.startsWith('push:')) {
                  this._logMeta(svc, 'err', 'cover (push) could not be written', 'WARN');
                }
                try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
                if (converted) {
                  rt.currentSlsUrl = coverUrl;
                  rt.coverFailUrl = null;
                } else {
                  // the previous track's cover must not stay with the new title: logo back until a download
                  // works; retried at the next ticks, given up after 3 tries for the same address
                  try { fs.unlinkSync(path.resolve(slideDir, 'cover.jpg')); } catch { /* none */ }
                  rt.coverFailCount = rt.coverFailUrl === coverUrl ? (rt.coverFailCount || 0) + 1 : 1;
                  rt.coverFailUrl = coverUrl;
                  if (rt.coverFailCount >= 3) rt.currentSlsUrl = coverUrl;
                }
              }
            }
          } catch (err) {
            this._logMeta(svc, 'err', `json parse failed: ${String(err?.message || err)}`, 'WARN');
            rt.jsonLogSummary = null;
            metaStatus = { ok: false, msg: `invalid JSON: ${String(err?.message || err).slice(0, 80)}` };
          }
        }
      }
      // Cleanup cover.jpg when JSON fetch fails or returns no cover URL
      if (!slsUrl) {
        const coverPath = path.resolve(slideDir, 'cover.jpg');
        if (safeExists(coverPath)) {
          try { fs.unlinkSync(coverPath); } catch { /* ignore */ }
          this._logMeta(svc, 'cleanup', 'removed stale cover.jpg (no cover from JSON)');
        }
        rt.currentSlsUrl = null;   // also when a failed download never set it ('' before)
      }
      if (!dlsValue && defaultDlsAllowed) {
        dlsValue = svc.metadata?.defaultDls || '';
        if (dlsValue) this._logMeta(svc, 'json', `fallback DLS: "${dlsValue}"`);
      }
    } else if (mode === 'XML') {
      const url = String(svc.metadata?.url || '');
      const xml = this._dropoutDelayed(svc, rt, url ? await this._fetchText(url) : '');
      if (xml) {
        const artistKey = svc.metadata?.artistKey || 'artist';
        const titleKey = svc.metadata?.titleKey || 'title';
        const slsKey = svc.metadata?.slsKey || 'slide';
        const artist = this._extractXmlValue(xml, artistKey);
        const title = this._extractXmlValue(xml, titleKey);
        dlsValue = [artist, title].filter(Boolean).join(' - ');
        slsUrl = this._extractXmlValue(xml, slsKey);
      }
      if (!dlsValue && defaultDlsAllowed) dlsValue = svc.metadata?.defaultDls || '';
    }

    // Override SLS URL from service config (works for ALL modes including NONE)
    if (svc.metadata?.slsUrl) {
      slsUrl = String(svc.metadata.slsUrl).trim();
    }

    rt.metaStatus = { ...metaStatus, at: Date.now() };

    // Text broken upstream (double UTF-8, lost character "�") repaired before it goes on air
    dlsValue = cleanDlsText(dlsValue);
    // Write DLS file to runtime directory (with DL+ support if enabled)
    // a free DLS text is also rewritten when only its artist / title (DL+ tags) change
    const dlsTagsKey = dlsTags ? `${dlsTags.artist}\n${dlsTags.title}` : '';
    if (dlsValue !== rt.currentDls || dlsTagsKey !== (rt.currentDlsTags || '')) {
      this._logMeta(svc, 'dls', `"${dlsValue}"`);
      this._writeDlsFile(svc, dlsValue, dlsTags);
      rt.currentDls = dlsValue;
      rt.currentDlsTags = dlsTagsKey;
    }

    // Download and convert SLS to 320x240 JPEG (skip for JSON / PUSH — handled inline above)
    if (mode !== 'JSON' && mode !== 'PUSH') {
      if (slsUrl && slsUrl !== rt.currentSlsUrl) {
        if (slsRetryDue(rt, slsUrl, nowMs())) {
          const ok = await this.downloadSlideForService(svc);
          if (ok) {
            rt.currentSlsUrl = slsUrl;
            rt.slsFail = null;
          } else {
            const delay = noteSlsFailure(rt, slsUrl, nowMs());
            this._logMeta(svc, 'sls', `logo retried in ${Math.round(delay / 60000)} min (failure ${rt.slsFail.fails} in a row)`);
          }
        }
      } else if (!slsUrl && defaultSlsAllowed) {
        this._copyDefaultSls(slideDir);
      }
    }

    // put the new cover (or the logos again) on air
    this._syncAirSlides(svc);
  }

  // EDI over SRT outputs (NETWORK mode, 'edi-srt' in odr/outputs.js): one srt-live-transmit per output, SRT
  // listener on o.port (UDP), fed by odr-dabmux with EDI/UDP on 127.0.0.1:o.localPort. Not part of the ON AIR
  // decision: a relay that stops is started again after SRT_RETRY_MS, the multiplex and the other outputs carry
  // on. The passphrase goes through the environment ($SRT_PASS): never in the logged arguments nor in the log.
  // State for /api/mux/outputs: this._srtState { id: { running, connected, sinceMs, restarts, error } }.
  _startSrtRelays() {
    for (const st of Object.values(this._srtState || {})) clearTimeout(st.timer);
    this._srtState = {};
    const dm = this.settings.dabmux || {};
    if (String(dm.txMode || '').toUpperCase() !== 'NETWORK') return;
    const gen = this._muxGen;
    for (const o of srtOutputs(dm.outputs)) this._spawnSrtRelay(o, gen);
  }

  _spawnSrtRelay(o, gen) {
    const st = this._srtState[o.id] || (this._srtState[o.id] = { running: false, connected: false, sinceMs: 0, restarts: 0, error: null, timer: null });
    const tag = `EDI over SRT "${o.name}"`;
    if (!this.pm.binaryExists('srt-live-transmit')) {
      st.error = 'srt-live-transmit not found (install the package srt-tools)';
      this.logger.line('mux', `${tag}: ${st.error} — this output sends nothing`, 'ERROR');
      return;
    }
    const target = `srt://:${o.port}?mode=listener&latency=${o.latency}${o.passphrase ? '&passphrase=$SRT_PASS' : ''}`;
    try {
      // srt-live-transmit prints its addresses (passphrase included) at start-up: masked by sed before the log
      // (-q would also hide the connection messages read below); its byte counts every 5 s are dropped (log size).
      // One process group: a stop kills both. -s:1000 -pf:json: link stats every 1000 packets (lost / resent /
      // dropped), read by srtLossReport, never logged as they are.
      const script = `srt-live-transmit -s:1000 -pf:json "udp://127.0.0.1:${o.localPort}" "${target}" 2>&1 | sed -u -e "/ bytes lost, /d" -e "s/passphrase=[^&' ]*/passphrase=(hidden)/g" >&2`;
      this.pm.spawn(`mux:srt:${o.id}`, '/bin/sh', ['-c', script], {
        env: { ...process.env, SRT_PASS: o.passphrase || '' },
        onStderr: (line) => {
          const loss = srtLossReport(st, line, Date.now());
          if (loss !== null) { if (loss) this.logger.line('mux', `${tag}: ${loss.msg}`, loss.level); return; }
          if (/Accepted SRT target connection/i.test(line)) {
            Object.assign(st, { connected: true, sinceMs: Date.now(), error: null });
            this.logger.line('mux', `${tag}: transmitter connected`);
          } else if (/SRT target disconnected/i.test(line)) {
            Object.assign(st, { connected: false, sinceMs: Date.now() });
            // option 'Alert when the transmitter disconnects' read from the saved settings (may change ON AIR)
            const live = srtOutputs(this.settings.dabmux?.outputs).find((x) => x.id === o.id) || o;
            this.logger.line('mux', `${tag}: transmitter disconnected${live.alerts === false ? ' (alerts off for this output)' : ''}`, live.alerts === false ? 'INFO' : 'WARN');
          } else if (/BADSECRET|Incorrect passphrase/i.test(line)) {   // a caller with another passphrase (or none)
            if (Date.now() - (st.rejectMs || 0) > 60000) this.logger.line('mux', `${tag}: a transmitter was refused: wrong passphrase`, 'WARN');
            st.rejectMs = Date.now();
          } else if (/error|fail|cannot|unable/i.test(line)) st.error = line.slice(0, 200);
        },
        onExit: (code) => {
          Object.assign(st, { running: false, connected: false, sinceMs: Date.now() });
          if (!this.muxRunning || gen !== this._muxGen) return;   // stopped with the multiplex
          st.restarts += 1;
          this.logger.line('mux', `${tag}: relay stopped (code=${code})${st.error ? `: ${st.error}` : ''} — restarted in ${SRT_RETRY_MS / 1000} s`, 'WARN');
          clearTimeout(st.timer);
          st.timer = setTimeout(() => { if (this.muxRunning && gen === this._muxGen) this._spawnSrtRelay(o, gen); }, SRT_RETRY_MS);
          st.timer.unref?.();
        },
      });
      Object.assign(st, { running: true, sinceMs: Date.now(), error: null });
    } catch (e) {
      st.error = e?.message || String(e);
      this.logger.line('mux', `${tag}: ${st.error}`, 'ERROR');
    }
  }

  srtStatus() {
    const out = {};
    for (const [id, st] of Object.entries(this._srtState || {})) {
      out[id] = { running: this.pm.isRunning(`mux:srt:${id}`), connected: st.connected, sinceMs: st.sinceMs, restarts: st.restarts, error: st.error, rejectMs: st.rejectMs || 0 };
    }
    return out;
  }

  // Local HackRF chain (odr-dabmod + hackrf_transfer): the HACKRF mode (settings.dabmux.hackrf,
  // EDI port ediTcpListenPort) or the HackRF output of the NETWORK mode (its own settings and
  // port). null = no local HackRF chain.
  _localHackrf() {
    const dm = this.settings.dabmux || {};
    const mode = String(dm.txMode || 'EASYDAB').toUpperCase();
    if (mode === 'HACKRF') return { hk: dm.hackrf || {}, ediPort: Number(dm.ediTcpListenPort) || 13000 };
    if (mode === 'NETWORK') {
      const o = localHackrfOutput(dm.outputs);
      if (o) return { hk: o, ediPort: o.port };
    }
    return null;
  }

  // true when the local SDR chain is odr-dabmod alone (SoapySDR, the 'sdr' output); false = hackrf_transfer
  _localSoapy() {
    const hk = this._localHackrf()?.hk;
    return hk?.type === 'sdr' && !sdrUsesHackrfTransfer(hk);
  }

  // Writes dabmod.ini and spawns the local modulator chain: odr-dabmod (+ hackrf_transfer unless SoapySDR).
  // Synchronous (throws on a bad setting). Called by startMux() and by the watchdog to restart a
  // broken / stalled chain without touching the encoders or odr-dabmux.
  _spawnLocalModulator(localHk) {
    const hk = localHk.hk;
    const dabBlock = hk.dabBlock || '7A';
    const freqHz = DAB_FREQ_TABLE[dabBlock];
    if (!freqHz) throw new Error(`Unknown DAB block: ${dabBlock}`);

    // numbers only: these values are written into dabmod.ini (the legacy HackRF settings are not normalized)
    const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
    const rate = num(hk.rate, 0) || 4096000;
    const soapy = this._localSoapy();   // NETWORK 'sdr' output; HACKRF mode / 'hackrf' output = hackrf_transfer
    const fifoPath = path.resolve(this.runtimeDir, 'ofdm.fifo');
    const filtertapsPath = path.resolve(this.runtimeDir, 'filtertaps.txt');
    const dabmodIniPath = path.resolve(this.runtimeDir, 'dabmod.ini');

    // Copy filtertaps.txt to runtime dir (the .deb does not ship it: built-in default when absent)
    const srcFilterTaps = path.resolve(this.dataDir, 'filtertaps.txt');
    if (safeExists(srcFilterTaps)) fs.copyFileSync(srcFilterTaps, filtertapsPath);
    else fs.writeFileSync(filtertapsPath, DEFAULT_FILTERTAPS, 'utf8');

    // Create FIFO if not exists (hackrf_transfer chain only)
    if (!soapy && !safeExists(fifoPath)) {
      try { execFileSync('mkfifo', [fifoPath]); } catch (e) {
        throw new Error(`Failed to create FIFO ${fifoPath}: ${e.message}`);
      }
    }

    // Generate dabmod.ini
    const ediPort = localHk.ediPort;
    // SDR output saved before the gain limits: a TX gain above the device maximum is refused by the device
    // (the HackRF then transmits at gain 0) and a digital gain above 1 clips the signal — brought back to
    // the limit, with a warning (the panel refuses those values since 1.10.7)
    let txGain = hk.txGain;
    let digitalGain = num(hk.digitalGain, 1);
    if (hk.type === 'sdr') {   // hackrf_transfer chain too (HackRF 'sdr' output)
      const gmax = SDR_DEVICES[hk.device]?.maxTxGain;
      if (gmax !== undefined && Number(txGain) > gmax) {
        this.logger.line('mux', `SDR TX gain ${txGain} above the ${SDR_DEVICES[hk.device].label} maximum: ${gmax} used — set it in Multiplex & modulator`, 'WARN');
        txGain = gmax;
      }
      if (digitalGain > SDR_MAX_DIGITAL_GAIN) {
        this.logger.line('mux', `SDR digital gain ${digitalGain} above ${SDR_MAX_DIGITAL_GAIN}: ${SDR_MAX_DIGITAL_GAIN} used — set it in Multiplex & modulator`, 'WARN');
        digitalGain = SDR_MAX_DIGITAL_GAIN;
      } else if (digitalGain > 1) {
        this.logger.line('mux', `SDR digital gain ${digitalGain} (above 1): more power, but the signal is clipped (distortion, spill on the adjacent channels)`, 'WARN');
      }
    }
    const dabmodConfig = buildDabModConfig({
      source: `tcp://localhost:${ediPort}`,
      maxFramesQueued: num(hk.maxFramesQueued, 0) || 580,
      gainmode: num(hk.gainmode, 2),
      digitalGain,
      rate,
      filtertapsPath,
      fifoPath,
      ...(soapy ? { soapy: { device: sdrDeviceString(hk), masterClockRate: hk.masterClockRate, txGain, freqHz, bandwidth: hk.bandwidth, txAntenna: hk.txAntenna } } : {})
    });
    fs.writeFileSync(dabmodIniPath, dabmodConfig, 'utf8');
    this.logger.line('mux', `generated dabmod.ini: ${dabmodIniPath}`);

    // Start odr-dabmod
    this.pm.spawn('mux:odr-dabmod', 'odr-dabmod', [dabmodIniPath], {
      ...(soapy ? {
        onStderr: (line) => {
          // the device may apply another gain than asked (out of its range): never silently
          const ag = /SoapySDR:Actual TX gain:\s*(-?[\d.]+)/.exec(line);
          if (ag && Math.abs(Number(ag[1]) - Number(txGain)) > 0.5) {
            this.logger.line('mux', `SDR TX gain: ${txGain} asked, the device applied ${Number(ag[1])} — check the TX gain range of the device`, 'WARN');
          }
          if (/Error making SoapySDR device/i.test(line)) {   // once per failed start (not 'Cannot create…', same error)
            const msg = `SDR not detected (SoapySDR ${sdrDeviceString(hk)}) — check the device and its SoapySDR module`;
            if (this._modState?.failing) { this.logger.line('mux', `${msg} (retry ${this._modState.attempts})`, 'WARN'); return; }   // already reported
            this.logger.line('mux', msg, 'ERROR');
            if (!this._otherOutputsOn()) {   // other outputs on air: shown on the SDR output only
              this.lastError = msg;
              this.muxStatus = 'fail';
            }
          }
        }
      } : {}),
      onExit: (code) => {
        if (this.muxRunning && code !== 0 && !this._modRestarting) {   // Apply now restart: not a crash
          // while the watchdog retries a broken chain: WARN (the failure was already reported as ERROR)
          this.logger.line('mux', `odr-dabmod crashed (code=${code})`, this._modState?.failing ? 'WARN' : 'ERROR');
        }
      }
    });
    this.logger.line('mux', `started odr-dabmod (block=${dabBlock}, freq=${freqHz}Hz${soapy ? `, SoapySDR ${sdrDeviceString(hk)}, txGain=${txGain}, digitalGain=${digitalGain}` : ''})`);

    // Start hackrf_transfer (SoapySDR driver: none, odr-dabmod sends to the HackRF itself)
    if (!soapy) {
      const hackrfCmd = buildHackrfTransferCommand({
        fifoPath, freqHz, txGain: hk.type === 'sdr' ? hackrfTransferGain(txGain) : (hk.txGain ?? 47), rate
      });
      this.pm.spawn('mux:hackrf_transfer', hackrfCmd.bin, hackrfCmd.args, {
        onStderr: (line) => {
          if (/hackrf.*not found/i.test(line)) {
            const msg = 'HackRF not detected — please connect HackRF device';
            // watchdog restart of the chain: keep the mux (and the other outputs) on air, retry later
            if (this._modState?.attempts) { this.logger.line('mux', `${msg} (retry ${this._modState.attempts})`, 'WARN'); return; }
            this.logger.line('mux', msg, 'ERROR');
            if (this._otherOutputsOn()) {
              // other outputs (EasyDAB, EDI…) on air: the mux stays ON AIR, the HackRF output alone shows
              // the error and the watchdog restarts the chain every MOD_RETRY_MS until the HackRF is plugged in
              const st = this._modState;
              if (st && !st.failing) Object.assign(st, { failing: true, failingSinceMs: Date.now(), restartAfterMs: Date.now() + MOD_RETRY_MS });
              return;
            }
            this.lastError = msg;
            this.muxStatus = 'fail';
            this.stopMux().catch(() => {});
          }
        },
        onExit: (code) => {
          // any exit while ON AIR is a failure, a clean one (code 0) too: a stopped dabmux left the
          // dashboard ON AIR before. stopMux() clears muxRunning first, so a requested stop never lands here.
          if (this.muxRunning && !this._modRestarting) {   // Apply now restart: not a crash
            this.logger.line('mux', `hackrf_transfer crashed (code=${code})`, this._modState?.failing ? 'WARN' : 'ERROR');
          }
        }
      });
      this.logger.line('mux', `started hackrf_transfer (freq=${freqHz}Hz, txGain=${hk.txGain ?? 47})`);
    }
  }

  // Watchdog (every 5 s, ON AIR): the local modulator chain must be alive and, with SoapySDR, really send
  // frames — odr-dabmod keeps running without any error when its device is unplugged, only its 'sdr frames'
  // counter (remote control, read-only) stops. Broken or stalled = reported once (ERROR, muxStatus fail),
  // then this chain alone is restarted every MOD_RETRY_MS until it transmits again (INFO); the encoders,
  // odr-dabmux and the other outputs stay on air. The previous behaviour only logged "chain broken".
  // Line telling that an incident is over: Telegram "✅ RESOLVED" when its option is on (logger.recovery),
  // an ordinary INFO line otherwise (or with a logger without that method)
  _logRecovery(kind, scope, msg) {
    if (typeof this.logger.recovery === 'function') this.logger.recovery(kind, scope, msg);
    else this.logger.line(scope, msg);
  }

  // NETWORK mode: an output other than the local SDR / HackRF is ON (the mux still feeds a transmitter)
  _otherOutputsOn() {
    const dm = this.settings?.dabmux || {};
    if (String(dm.txMode || '').toUpperCase() !== 'NETWORK') return false;
    return (dm.outputs || []).some((o) => o.enabled !== false && o.type !== 'hackrf' && o.type !== 'sdr');
  }

  async _superviseLocalModulator() {
    const localHk = this._localHackrf();
    if (!localHk || this._modRestarting) return;   // Apply now is restarting the chain
    const st = this._modState || (this._modState = { lastFrames: -1, lastProgressMs: Date.now(), failing: false, failingSinceMs: 0, restartAfterMs: 0, attempts: 0 });
    const now = Date.now();
    const label = localHk.hk.type === 'sdr' ? 'SDR' : 'HACKRF';
    const soapy = this._localSoapy();
    const dabmodAlive = this.pm.isRunning('mux:odr-dabmod');
    // SoapySDR: odr-dabmod is the whole chain (no hackrf_transfer)
    const hackrfAlive = soapy ? dabmodAlive : this.pm.isRunning('mux:hackrf_transfer');
    let problem = null;
    if (!dabmodAlive || !hackrfAlive) {
      problem = `${label} chain broken: dabmod=${dabmodAlive} hackrf=${hackrfAlive}`;
    } else if (soapy) {
      const v = await getDabmodValue('sdr', 'frames', { port: this.dabmodRcPort ?? 2121 });   // telnetport of dabmod.ini
      if (!this.muxRunning) return;   // Stop pressed meanwhile
      const frames = v === null ? NaN : Number(v);   // NaN = remote control not reachable: no verdict
      if (Number.isFinite(frames) && frames > st.lastFrames) {
        st.lastFrames = frames;
        st.lastProgressMs = now;
      } else if (Number.isFinite(frames) && now - st.lastProgressMs > MOD_STALL_MS) {
        problem = `${label} stalled: no frame sent for ${Math.round((now - st.lastProgressMs) / 1000)} s (device unplugged or blocked?)`;
      }
    }

    if (!problem) {
      // back on air: SoapySDR = frames sent since the restart; hackrf_transfer = alive for MOD_STABLE_MS
      const recovered = soapy ? st.lastFrames > 0 && st.lastProgressMs >= (st.restartedMs || 0) : now - (st.restartedMs || 0) >= MOD_STABLE_MS;
      if (st.failing && recovered) {
        this._logRecovery('outputs', 'watchdog', `${label} transmitting again (after ${Math.round((now - st.failingSinceMs) / 1000)} s, ${st.attempts} restart(s))`);
        st.failing = false;
        st.attempts = 0;
        if (this.muxStatus === 'fail') this.muxStatus = 'on';
      }
      return;
    }

    if (!st.failing) {   // reported once per incident
      st.failing = true;
      st.failingSinceMs = now;
      st.restartAfterMs = 0;
      this.logger.line('watchdog', `${problem} — restarting the ${label} chain every ${MOD_RETRY_MS / 1000} s until it transmits again`, 'ERROR');
      // other outputs (EasyDAB, EDI…) still on air: the mux stays ON AIR, the SDR output alone shows it
      if (!this._otherOutputsOn()) {
        this.lastError = problem;
        this.muxStatus = 'fail';
      }
    }
    if (now < st.restartAfterMs) return;
    st.restartAfterMs = now + MOD_RETRY_MS;
    st.attempts += 1;
    this.logger.line('watchdog', `restarting the ${label} chain (attempt ${st.attempts}): ${problem}`);
    try { await this.pm.stop('mux:hackrf_transfer'); } catch { /* not running */ }
    try { await this.pm.stop('mux:odr-dabmod', DABMOD_STOP); } catch { /* not running */ }
    if (!this.muxRunning) return;   // Stop pressed meanwhile: never spawn after it
    if (this.pm.isRunning('mux:odr-dabmod') || this.pm.isRunning('mux:hackrf_transfer')) {
      st.restartAfterMs = now + 5000;   // still exiting (SIGKILL sent): spawn at the next tick
      return;
    }
    st.lastFrames = -1;   // counter restarts at 0 with the new odr-dabmod
    st.lastProgressMs = Date.now();
    st.restartedMs = Date.now();
    try {
      this._spawnLocalModulator(this._localHackrf());
    } catch (e) {
      this.logger.line('watchdog', `${label} restart failed: ${e?.message || e}`, 'WARN');
    }
  }

  // 'Apply now' of a HackRF output driven by hackrf_transfer: DAB block / TX gain cannot change live, the
  // local chain (odr-dabmod + hackrf_transfer) is restarted alone — odr-dabmux and the encoders stay on air
  async restartLocalModulator() {
    if (!this.muxRunning || !this._localHackrf() || this._modRestarting) return false;
    this._modRestarting = true;
    try {
      try { await this.pm.stop('mux:odr-dabmod', DABMOD_STOP); } catch { /* not running */ }   // same order as stopMux
      try { await this.pm.stop('mux:hackrf_transfer'); } catch { /* not running */ }
      if (!this.muxRunning) return false;   // Stop pressed meanwhile
      if (this._modState) Object.assign(this._modState, { lastFrames: -1, lastProgressMs: Date.now(), restartedMs: Date.now() });
      this._spawnLocalModulator(this._localHackrf());
      return true;
    } finally {
      this._modRestarting = false;
    }
  }

  // Tracked like the stop (_startInFlight): a second Start during a start (double click, two browser tabs,
  // Start pressed during a restart) bumped _muxGen — cancelling the first start — and found its encoders
  // running ('Process already running'); its rollback stopped odr-dabmux: both failed, off air.
  // It now gets the outcome of the start in progress (ON AIR, or the same error).
  startMux() {
    if (this._startInFlight) {
      this.logger.line('mux', 'start: a start is already in progress, waiting for it');
      return this._startInFlight;
    }
    const run = this._startMuxNow();
    this._startInFlight = run;
    run.catch(() => {}).finally(() => { if (this._startInFlight === run) this._startInFlight = null; });
    return run;
  }

  async _startMuxNow() {
    // A Stop still stopping processes (muxRunning is already false): wait for it, else the start found
    // e.g. svc:X:padenc still running ('Process already running') and rolled back.
    if (this._stopInFlight) {
      this.logger.line('mux', 'start: waiting for the stop in progress');
      await this._stopInFlight;
    }
    if (this.muxRunning) {
      throw new Error('The multiplex is already running (ON AIR).');
    }
    this.muxStatus = 'off';
    this.lastError = null;
    this._applyPendingMux('start');   // changes saved 'for the next restart' (refused = previous settings, reported)

    const totalCu = sumCU(this.preset.services);
    if (totalCu > 864) {
      throw new Error(`Capacity exceeded: ${totalCu} CU (max 864). Reduce bitrates/protection or disable services.`);
    }

    this.logger.line('mux', '--- START SEQUENCE ---');

    // Preflight: check required binaries
    const missingOdr = [];
    const missingOther = [];
    if (!this.pm.binaryExists('odr-dabmux')) missingOdr.push('odr-dabmux');
    if (!this.pm.binaryExists('odr-audioenc')) missingOdr.push('odr-audioenc');
    if (!this.pm.binaryExists('odr-padenc')) missingOdr.push('odr-padenc');
    if (this._localHackrf()) {
      if (!this.pm.binaryExists('odr-dabmod')) missingOdr.push('odr-dabmod');
      // SoapySDR (the 'sdr' output): odr-dabmod drives the device, no hackrf_transfer
      if (!this._localSoapy() && !this.pm.binaryExists('hackrf_transfer')) missingOther.push('hackrf_transfer');
    }
    if (missingOdr.length || missingOther.length) {
      const parts = [];
      if (missingOdr.length) parts.push(`${missingOdr.join(', ')} (install ODR-mmbTools)`);
      if (missingOther.length) parts.push(`${missingOther.join(', ')} (install libhackrf / hackrf)`);
      const msg = `Missing binaries: ${parts.join('; ')}`;
      this.logger.line('mux', msg, 'ERROR');
      throw new Error(msg);
    }

    // Reset runtime so every start uses current service config (fresh activeUri, etc.)
    this._initRuntime();

    // generate mux file
    const muxText = buildMuxConfig({ settings: this.settings, preset: this.preset });
    const muxPath = path.resolve(this.runtimeDir, 'current.mux');
    fs.writeFileSync(muxPath, muxText, 'utf8');
    this.logger.line('mux', 'generated mux: Ok');

    // Atomic start with rollback on failure. A Stop pressed during the start (it only cleans up while
    // muxRunning is false) bumps _muxGen: the start is then cancelled instead of declaring ON AIR.
    const gen = this._muxGen = (this._muxGen || 0) + 1;
    const stillWanted = () => { if (gen !== this._muxGen) throw new Error('start cancelled (Stop pressed)'); };
    const startedServices = [];
    try {
      for (const svc of this.preset.services.filter((s) => s.enabled)) {
        await this._startService(svc);
        startedServices.push(svc);
        stillWanted();
      }

      const dabmuxCmd = buildDabMuxCommand(muxPath);
      // why odr-dabmux stops (its stderr is only logged at DEBUG level): added to the messages below
      let muxErrLine = null;
      const muxWhy = () => {
        // 'Address already in use' does not say which port: looked up (odr-dabmux is dead, its own ports are free)
        const taken = /address already in use|could not bind to port/i.test(muxErrLine || '') ? takenMuxPorts(muxText) : [];
        if (taken.length) {
          const nameOf = (p) => { const s = this.preset.services.find((x) => Number(x.network?.ediOutputTcp?.port) === p); return s ? `${p} ${s.identity?.ps8 || s.id}` : `${p}`; };
          return `: port already used by another program (${taken.map(nameOf).join(', ')})`;
        }
        return muxErrLine ? `: ${muxErrLine}` : '';
      };
      this.pm.spawn('mux:odr-dabmux', dabmuxCmd.bin, dabmuxCmd.args, {
        onStderr: (line) => { if (!muxErrLine) muxErrLine = dabmuxErrorLine(line); },
        onExit: (code) => {
          // any exit while ON AIR is a failure, a clean one (code 0) too: a stopped dabmux left the
          // dashboard ON AIR before. stopMux() clears muxRunning first, so a requested stop never lands here.
          if (this.muxRunning) {
            this.logger.line('mux', `odr-dabmux crashed (code=${code})${muxWhy()} — stopping all`, 'ERROR');
            this.stopMux().then(() => {
              this.muxStatus = 'fail';
            }).catch(() => {
              this.muxStatus = 'fail';
            });
          }
        }
      });

      // ---- HACKRF: start odr-dabmod + hackrf_transfer ----
      // Wait briefly for odr-dabmux to open its EDI TCP port before odr-dabmod connects
      await new Promise((resolve) => setTimeout(resolve, 500));
      stillWanted();
      // ON AIR is declared only with odr-dabmux alive: an exit during these 500 ms went unnoticed before
      if (!this.pm.isRunning('mux:odr-dabmux')) throw new Error(`odr-dabmux stopped at start-up${muxWhy() || ' (reason in the log, DEBUG level)'}`);

      const localHk = this._localHackrf();   // HACKRF mode, or the HackRF output of the NETWORK mode
      if (localHk) {
        // fresh supervision state of the local modulator (watchdog: frames counter, restarts)
        this._modState = { lastFrames: -1, lastProgressMs: Date.now(), failing: false, failingSinceMs: 0, restartAfterMs: 0, attempts: 0 };
        this._spawnLocalModulator(localHk);
      }
      this._startSrtRelays();   // EDI over SRT outputs: never fails the start (see _spawnSrtRelay)
    } catch (err) {
      // Rollback: stop any started services
      this.logger.line('mux', `start failed, rolling back: ${err?.message || err}`, 'ERROR');
      for (const svc of startedServices) {
        try { await this._stopService(svc); } catch { /* ignore */ }
      }
      try { await this.pm.stop('mux:odr-dabmod', DABMOD_STOP); } catch { /* ignore */ }
      try { await this.pm.stop('mux:hackrf_transfer'); } catch { /* ignore */ }
      try { await this.pm.stopAll('mux:srt:'); } catch { /* ignore */ }
      try { await this.pm.stop('mux:odr-dabmux'); } catch { /* ignore */ }
      this.muxStatus = gen !== this._muxGen ? 'off' : 'fail';   // cancelled by Stop: off, not failed
      throw err;
    }

    this.muxRunning = true;
    this.muxStatus = 'on';
    this.muxSinceMs = Date.now();
    this._persistMuxState(true);
    this._startWatchdog();
    this._startMetadataLoop();
  }

  // Tracked so that startMux() waits for the end of a stop in progress (_stopInFlight).
  stopMux() {
    const run = this._stopMuxNow();
    const tracked = run.catch(() => {}).finally(() => { if (this._stopInFlight === tracked) this._stopInFlight = null; });
    this._stopInFlight = tracked;
    return run;
  }

  async _stopMuxNow() {
    this.logger.line('mux', '--- STOP SEQUENCE ---');
    this._muxGen = (this._muxGen || 0) + 1;   // cancels a start still in progress
    this._stopWatchdog();
    this._stopMetadataLoop();

    if (!this.muxRunning) {
      this.logger.line('mux', 'stop requested while muxRunning=false; forcing svc cleanup');
      await this.pm.stopAll('svc:');
      await this.pm.stopAll('mux:');
      this.streamBuffers.stopAll();

      // Reset DLS and status for clean UI display when stopped
      for (const svc of this.preset.services) {
        const rt = this.serviceRuntime.get(svc.id);
        if (rt) {
          const defaultDlsAllowed = svc.metadata?.defaultDlsAllowed !== false;
          rt.currentDls = defaultDlsAllowed ? (svc.metadata?.defaultDls || '') : '';
          rt.dlplusActive = false;
          rt.status = 'STOPPED';
        }
      }

      if (this.muxStatus === 'fail') {
        this.muxStatus = 'off';
        this.muxSinceMs = Date.now();
      }
      this._persistMuxState(false);
      this._applyPendingMux('stop');
      return;
    }

    // Disarm onExit crash handler BEFORE killing dabmux
    this.muxRunning = false;
    this.muxSinceMs = Date.now();

    // HackRF chain: odr-dabmod first (SIGINT, clean exit), hackrf_transfer then reads the end of the FIFO and
    // closes the HackRF itself. Consumer first made odr-dabmod die of SIGPIPE: an ERROR line (alert) at each Stop.
    try { await this.pm.stop('mux:odr-dabmod', DABMOD_STOP); } catch (e) {
      if (e?.message !== 'not running') this.logger.line('mux', `stop odr-dabmod: ${e?.message || e}`, 'WARN');
    }
    try { await this.pm.stop('mux:hackrf_transfer'); } catch (e) {
      if (e?.message !== 'not running') this.logger.line('mux', `stop hackrf_transfer: ${e?.message || e}`, 'WARN');
    }
    try { await this.pm.stop('mux:odr-dabmux'); } catch (e) {
      this.logger.line('mux', `stop mux error: ${e?.message || e}`, 'WARN');
    }

    for (const svc of this.preset.services) {
      try { await this._stopService(svc); } catch (e) {
        this.logger.line(`svc:${svc.id}`, `stop error: ${e?.message || e}`, 'WARN');
      }
    }

    // Fallback: clean up any remaining processes
    await this.pm.stopAll('svc:');
    await this.pm.stopAll('mux:');
    this.streamBuffers.stopAll();

    // Reset DLS and status for clean UI display when stopped
    for (const svc of this.preset.services) {
      const rt = this.serviceRuntime.get(svc.id);
      if (rt) {
        const defaultDlsAllowed = svc.metadata?.defaultDlsAllowed !== false;
        rt.currentDls = defaultDlsAllowed ? (svc.metadata?.defaultDls || '') : '';
        rt.dlplusActive = false;
        rt.status = 'STOPPED';
      }
    }

    this.muxStatus = 'off';
    this._persistMuxState(false);
    this._applyPendingMux('stop');   // mux off: the changes waiting for a restart reach the preset (and the next Start)
  }

  async _startService(svc) {
    const motDirAbs = this._resolveMotDir(svc);
    const fifoPath = path.resolve(motDirAbs, svc.pad.fifoName);
    const mtaPath = this._getMtaPath(svc);

    ensureDir(motDirAbs);
    ensureDir(path.dirname(mtaPath));

    // Direct input modes: external encoder pushes audio directly to dabmux — no audioenc/padenc
    const inputMode = (svc.input?.mode || '').toUpperCase();
    if (inputMode === 'ZMQ' || inputMode === 'EDI') {
      const rt = this.serviceRuntime.get(svc.id);
      if (rt) {
        rt.lastStartMs = nowMs();
        rt.encWasAlive = false;
        rt.status = 'RUNNING';
        rt.activeUri = null;
      }
      this.logger.line(`svc:${svc.id}`, `direct input mode ${inputMode} on port ${svc.network.ediOutputTcp.port} — no encoder spawned`);
      return;
    }

    // Pre-write DLS file so odr-padenc has content immediately
    const dlsAllowed = svc.metadata?.defaultDlsAllowed !== false;
    const dlsText = dlsAllowed ? (svc.metadata?.defaultDls || '') : '';
    if (dlsText) {
      this._writeDlsFile(svc, dlsText);
    }

    // create fifo if missing — synchronous to avoid race with padenc/audioenc
    if (!safeExists(fifoPath)) {
      try { execFileSync('mkfifo', [fifoPath]); } catch (e) {
        throw new Error(`Failed to create PAD FIFO ${fifoPath}: ${e.message}`);
      }
    }

    // padenc (watch the on-air slide directory, use runtime DLS file)
    const slideDir = path.resolve(motDirAbs, svc.pad?.slideDir || 'slide');
    const dlsRuntimePath = this._getDlsRuntimePath(svc);
    ensureDir(slideDir);
    const padCmd = buildPadEncCommand(svc, this._syncAirSlides(svc), dlsRuntimePath);
    this.pm.spawn(`svc:${svc.id}:padenc`, padCmd.bin, padCmd.args, { cwd: motDirAbs });

    // audioenc (uses the fifo name in cwd)
    const rt = this.serviceRuntime.get(svc.id);
    if (rt) rt.status = 'STARTING';

    const activeUri = rt?.activeUri || svc.input.uri;
    // audioenc failing to start after padenc: padenc is stopped too (the start rollback only stops the
    // services started completely, it stayed running before)
    try {
      const codecArgs = this._getCodecArgs(svc.audio?.codec);
      const audioCmd = buildAudioEncCommand({
        svc: { ...svc, audio: { ...svc.audio, codecArgs } },
        activeUri,
        mtaPath,
        dropoutFifo: this._dropoutFifo(svc, activeUri, Math.min(DROPOUT_START_PREFILL_MAX_SEC, Number(svc.input?.dropoutBufferSec) || 0))
      });
      if (rt) rt.encLastError = null;
      this.pm.spawn(`svc:${svc.id}:audioenc`, audioCmd.bin, audioCmd.args, {
        cwd: motDirAbs,
        onStderr: (text) => {
          const lvl = parseAudioLevel(text);
          if (lvl && rt) rt.audioLevels = lvl;
          const errLine = encoderErrorLine(text);
          if (errLine && rt) rt.encLastError = errLine;
        },
        onExit: () => { if (rt) rt.encExitMs = nowMs(); }
      });
    } catch (err) {
      try { await this.pm.stop(`svc:${svc.id}:padenc`); } catch { /* not running */ }
      this.streamBuffers.stop(svc.id);
      if (rt) rt.status = 'STOPPED';
      throw err;
    }

    if (rt) {
      rt.lastStartMs = nowMs();
      rt.encWasAlive = true;
      rt.status = 'RUNNING';
      rt.activeUri = activeUri;
    }
  }

  async _stopService(svc) {
    const rt = this.serviceRuntime.get(svc.id);
    if (rt) rt.status = 'STOPPING';

    const _inputMode = (svc.input?.mode || '').toUpperCase();
    if (_inputMode !== 'ZMQ' && _inputMode !== 'EDI') {
      await this.pm.stop(`svc:${svc.id}:audioenc`);
      await this.pm.stop(`svc:${svc.id}:padenc`);
      this.streamBuffers.stop(svc.id, 'service stopped');

      // mkfifo helper exits by itself
      await this.pm.stop(`svc:${svc.id}:mkfifo`);
    }

    if (rt) rt.status = 'STOPPED';
  }

  _startWatchdog() {
    if (this.watchdogTimer) return;
    this._underrunTrack = new Map();   // service id -> underrunReport() state, new for each Start

    this.watchdogTimer = setInterval(async () => {
      // CRITICAL FIX: Prevent concurrent watchdog execution
      if (this._watchdogRunning) {
        this.logger.line('watchdog', 'previous iteration still running, skipping', 'DEBUG');
        return;
      }

      if (!this.muxRunning) return;

      this._watchdogRunning = true;
      try {
        const inputStats = await this._dabmuxInputStats();   // once per tick; null = not available (no action)
        // underruns of every service ON (direct inputs included): log only, never an action
        if (inputStats) {
          if (!this._underrunTrack) this._underrunTrack = new Map();
          for (const svc of this.preset.services.filter((s) => s.enabled !== false)) {
            if (!this._underrunTrack.has(svc.id)) this._underrunTrack.set(svc.id, {});
            const track = this._underrunTrack.get(svc.id), u = inputStats[svc.id]?.underruns, now = nowMs();
            const rise = underrunRise(track, u, now);
            const urt = this.serviceRuntime.get(svc.id);
            if (urt && (rise > 0 || urt.underrunEvents?.length)) {
              urt.underrunEvents = (urt.underrunEvents || []).filter((e) => now - e.t < UNDERRUN_EVENTS_MS);
              if (rise > 0) urt.underrunEvents.push({ t: now, n: rise });
            }
            const r = underrunReport(track, u, now);
            if (r) this.logger.line(`svc:${svc.id}`, `odr-dabmux input underruns: +${r.delta} in ${Math.max(1, Math.round(r.sinceMs / 60000))} min (total ${r.total}) — audio gaps on air: the input does not deliver its data in time`, 'WARN');
          }
        }
        const watched = this.preset.services.filter((s) => s.enabled && s.watchdog?.enabled);
        const isDirect = (s) => ['ZMQ', 'EDI'].includes((s.input?.mode || '').toUpperCase());
        const tickNow = nowMs();
        const streamOk = await checkStreams(watched.filter((s) => !isDirect(s) && this.serviceRuntime.get(s.id)).flatMap((s) => {
          const r = this.serviceRuntime.get(s.id);
          return streamChecksDue({ mainUri: s.input?.uri, backupUri: s.input?.backupUri, activeUri: r.activeUri,
            encAlive: this.pm.isRunning(`svc:${s.id}:audioenc`), lastCheck: r.streamCheck, now: tickNow });
        }));
        for (const svc of watched) {
          const rt = this.serviceRuntime.get(svc.id);
          if (!rt) continue;

          // Skip direct input modes — no local encoder to monitor
          const _wdMode = (svc.input?.mode || '').toUpperCase();
          if (_wdMode === 'ZMQ' || _wdMode === 'EDI') continue;

          if (!rt.activeUri) rt.activeUri = svc.input.uri;

          // Check if encoder process is still alive
          const encKey = `svc:${svc.id}:audioenc`;
          const encAlive = this.pm.isRunning(encKey);

          // Health check main & backup (always, for both alive/dead paths)
          const hasDistinctBackup = svc.input.backupUri && svc.input.backupUri !== svc.input.uri;
          // checked this tick → stored; not checked (on air with its encoder alive, or not due) → last result
          const checkOf = (url) => {
            if (streamOk.has(url)) {
              rt.streamCheck = { ...(rt.streamCheck || {}), [url]: { ok: streamOk.get(url), at: nowMs() } };
              return { ok: streamOk.get(url), fresh: true };
            }
            return { ok: rt.streamCheck?.[url]?.ok === true, fresh: false };
          };
          const chkMain = checkOf(svc.input.uri);
          const chkBackup = hasDistinctBackup ? checkOf(svc.input.backupUri) : { ok: false, fresh: false };
          const okMain = chkMain.ok;
          const okBackup = chkBackup.ok;
          // Stop pressed during the HTTP checks above: the encoders were stopped on purpose, not crashed
          if (!this.muxRunning) break;

          // --- CRASH DETECTION (transition-based) ---
          // Only count a NEW crash on alive→dead transition
          if (!encAlive && rt.encWasAlive) {
            rt.consecutiveCrashes = (rt.consecutiveCrashes || 0) + 1;
            rt.lastDeathMs = nowMs();
            const ranMs = encoderRanMs(rt, rt.lastDeathMs);
            rt.status = 'ERROR';
            this.logger.line(`svc:${svc.id}`, `encoder died — crash #${rt.consecutiveCrashes}/${FAILOVER_CRASH_THRESHOLD}, ran ${Math.round(ranMs / 1000)}s, uri=${rt.activeUri}${rt.encLastError ? ` — ${rt.encLastError}` : ''}`, 'ERROR');
          }
          rt.encWasAlive = encAlive;

          // --- ENCODER DEAD: restart or failover ---
          if (!encAlive) {
            // CRITICAL: Check if mux is still running before attempting restart
            // Prevents race condition where stop was called during watchdog iteration
            if (!this.muxRunning) {
              this.logger.line(`svc:${svc.id}`, `encoder dead but mux stopping — skip restart`);
              continue;
            }

            const crashes = rt.consecutiveCrashes || 0;
            const activeIsMainUri = (rt.activeUri || svc.input.uri) === svc.input.uri;

            // Decide: switch to backup or restart on same URI?
            // When on backup, crashes restart on backup — probe handles return to main.
            // "Switch to backup on failure: No" forbids any automatic switch, crash included (it only
            // stopped the switch on silence before): the encoder then restarts on the stream it was on.
            const mayFailover = svc.watchdog?.switchToBackupOnSilence !== false;
            if (crashes >= FAILOVER_CRASH_THRESHOLD && hasDistinctBackup && activeIsMainUri && mayFailover) {
              // Threshold reached on main — switch to backup
              const targetUri = svc.input.backupUri;
              const targetOk = activeIsMainUri ? okBackup : okMain;

              this.logger.line(`svc:${svc.id}`, `failover: ${crashes} crashes — switching ${activeIsMainUri ? 'main' : 'backup'} => ${activeIsMainUri ? 'backup' : 'main'} (${targetUri}) [headOk=${targetOk}]`);
              rt.consecutiveCrashes = 0;
              await Promise.race([
                this._switchServiceUri(svc, targetUri),
                new Promise((_, reject) => setTimeout(() => reject(new Error('switch timeout')), 5000))
              ]).catch(err => {
                this.logger.line(`svc:${svc.id}`, `switch failed: ${err.message}`, 'WARN');
                rt.status = 'ERROR';
              });
            } else if (backupRetryMainDue(crashes, activeIsMainUri, hasDistinctBackup, mayFailover)) {
              // Backup keeps stopping — try the main again (back to the backup at its next crash)
              this.logger.line(`svc:${svc.id}`, `failover: backup stopped ${crashes} times in a row — trying main again (${svc.input.uri})`, 'WARN');
              rt.consecutiveCrashes = 0;
              await Promise.race([
                this._switchServiceUri(svc, svc.input.uri),
                new Promise((_, reject) => setTimeout(() => reject(new Error('switch timeout')), 5000))
              ]).catch(err => {
                this.logger.line(`svc:${svc.id}`, `switch failed: ${err.message}`, 'WARN');
                rt.status = 'ERROR';
              });
            } else if (crashes >= FAILOVER_CRASH_THRESHOLD && (!hasDistinctBackup || !mayFailover)) {
              // Threshold reached but no distinct backup (or switching turned off) — restart on same, log once
              this.logger.line(`svc:${svc.id}`, `failover: ${crashes} crashes but ${mayFailover ? 'no distinct backup' : 'switch to backup turned off'} — restarting on ${rt.activeUri}`);
              await Promise.race([
                this._switchServiceUri(svc, rt.activeUri || svc.input.uri),
                new Promise((_, reject) => setTimeout(() => reject(new Error('switch timeout')), 5000))
              ]).catch(err => {
                this.logger.line(`svc:${svc.id}`, `restart failed: ${err.message}`, 'WARN');
                rt.status = 'ERROR';
              });
            } else {
              // Under threshold — restart on current URI
              this.logger.line(`svc:${svc.id}`, `failover: restarting on ${rt.activeUri} (crash ${crashes}/${FAILOVER_CRASH_THRESHOLD})`);
              await Promise.race([
                this._switchServiceUri(svc, rt.activeUri || svc.input.uri),
                new Promise((_, reject) => setTimeout(() => reject(new Error('switch timeout')), 5000))
              ]).catch(err => {
                this.logger.line(`svc:${svc.id}`, `restart failed: ${err.message}`, 'WARN');
                rt.status = 'ERROR';
              });
            }
            continue;
          }

          // --- ENCODER ALIVE ---
          // ...but odr-dabmux receives nothing from it: stopped here, counted as a crash at the next tick
          if (noDataRestartDue(rt, inputStats?.[svc.id]?.state, nowMs()) && !this._switchLocks.has(`switch:${svc.id}`)) {
            this.logger.line(`svc:${svc.id}`, `encoder running but odr-dabmux gets no data from it for ${NODATA_RESTART_MS / 1000}s — encoder stopped, restarted as after a crash`, 'WARN');
            rt.noDataSinceMs = 0;
            await this.pm.stop(encKey);
            continue;
          }

          // Only reset crash counter after proven stability
          if (rt.consecutiveCrashes > 0 && rt.lastStartMs) {
            const upMs = nowMs() - rt.lastStartMs;
            if (upMs >= FAILOVER_STABLE_MS) {
              this._logRecovery('services', `svc:${svc.id}`, `encoder stable for ${Math.round(upMs / 1000)}s — crash counter reset (${svc.identity?.ps8 || svc.id} back on air)`);
              rt.consecutiveCrashes = 0;
              rt.encLastError = null;
            }
          }

          // only a real check moves these (the backup dot of app.js turns red after 30 s without success)
          if (chkMain.fresh && okMain) rt.lastOkMainMs = nowMs();
          if (chkBackup.fresh && okBackup) rt.lastOkBackupMs = nowMs();

          const thresholdMs = (svc.watchdog.silenceThresholdSec ?? 10) * 1000;

          // determine if active is failing
          let activeIsMain = false;
          if (rt.activeUri) {
            activeIsMain = rt.activeUri === svc.input.uri;
          }
          const activeOk = activeIsMain ? okMain : okBackup;
          // When encoder is alive, trust encoder state for status display regardless
          // of HTTP check result — headOk can fail for Icecast/SRT/HTTPS streams
          // even when audio is fine (HEAD rejected, timeout, slot full, etc.).
          const effectiveActiveOk = activeOk || encAlive;

          if (effectiveActiveOk) {
            rt.failuresSinceMs = 0;
            rt.warningSinceMs = 0;
            const backupUnstable = !activeIsMain && rt.consecutiveCrashes > 0;
            if (backupUnstable) {
              if (rt.status !== 'WARNING') rt.status = 'WARNING';
            } else if ((rt.consecutiveCrashes || 0) >= ENC_LOOP_CRASHES) {
              if (rt.status !== 'ERROR') rt.status = 'ERROR';   // restarting in a loop: not shown RUNNING
            } else if (rt.status && rt.status !== 'RUNNING') {
              rt.status = 'RUNNING';
            }
            // try returning to main if on backup
            if (!activeIsMain && svc.watchdog.returnToMainAfterSec > 0) {
              const backMs = svc.watchdog.returnToMainAfterSec * 1000;
              if (nowMs() - (rt.lastSwitchMs || 0) >= backMs && okMain) {
                // CRITICAL: Check if mux is still running before switching
                if (!this.muxRunning) {
                  this.logger.line(`svc:${svc.id}`, `mux stopping — skip return to main`);
                  continue;
                }
                // CRITICAL FIX: Timeout on switch to prevent blocking watchdog
                await Promise.race([
                  this._switchServiceUri(svc, svc.input.uri),
                  new Promise((_, reject) => setTimeout(() => reject(new Error('switch timeout')), 5000))
                ]).catch(err => {
                  this.logger.line(`svc:${svc.id}`, `switch to main failed: ${err.message}`, 'WARN');
                });
              }
            }
            continue;
          }

          // active failed
          if (!rt.failuresSinceMs) rt.failuresSinceMs = nowMs();
          if (!rt.warningSinceMs) rt.warningSinceMs = nowMs();

          const warnSec = Math.max(1, Number(svc.watchdog.warningThresholdSec ?? Math.floor((svc.watchdog.silenceThresholdSec ?? 10) / 2)));
          if (nowMs() - rt.warningSinceMs >= warnSec * 1000 && rt.status !== 'WARNING') {
            rt.status = 'WARNING';
          }

          if (nowMs() - rt.failuresSinceMs >= thresholdMs) {
            if (svc.watchdog.switchToBackupOnSilence && svc.input.backupUri) {
              const target = activeIsMain ? svc.input.backupUri : svc.input.uri;
              const targetOk = activeIsMain ? okBackup : okMain;

              if (targetOk) {
                // CRITICAL: Check if mux is still running before switching
                if (!this.muxRunning) {
                  this.logger.line(`svc:${svc.id}`, `mux stopping — skip switch to backup`);
                  continue;
                }
                // CRITICAL FIX: Timeout on switch to prevent blocking watchdog
                await Promise.race([
                  this._switchServiceUri(svc, target),
                  new Promise((_, reject) => setTimeout(() => reject(new Error('switch timeout')), 5000))
                ]).catch(err => {
                  this.logger.line(`svc:${svc.id}`, `switch to backup failed: ${err.message}`, 'WARN');
                });
                rt.failuresSinceMs = 0;
                rt.warningSinceMs = 0;
              }
            }
          }
        }
        // Local modulator (SDR / HackRF): alive, frames really sent, restarted when broken or stalled
        if (this.muxRunning && this._localHackrf()) {   // not after a Stop pressed during this iteration
          await this._superviseLocalModulator();
        }
      } catch (err) {
        this.logger.line('watchdog', `error: ${err?.message || err}`, 'ERROR');
      } finally {
        // CRITICAL FIX: Always release lock
        this._watchdogRunning = false;
      }
    }, 5000);

    this.logger.line('watchdog', 'started');
    this._startProbeLoop();
  }

  // odr-dabmux input stats by service id (read-only query of the management port, same sub_N mapping
  // as muxBuilder and /api/mux/stats); null when the port is off or the query fails
  async _dabmuxInputStats() {
    const port = Number(this.settings?.dabmux?.managementPort) || 0;
    if (!port) return null;
    const subToService = {};
    this.preset.services.filter((s) => s.enabled !== false)
      .sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0))
      .forEach((s, i) => { subToService[`sub_${i + 1}`] = { id: s.id, name: s.id }; });
    try {
      return normalizeValues(JSON.parse(await queryDabmux(port, 'values', { timeoutMs: 1000 })), subToService);
    } catch { return null; }
  }

  _stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
      this.logger.line('watchdog', 'stopped');
    }
    this._stopProbeLoop();
  }

  // Probe loop: runs a minimal odr-audioenc on the main URI for services currently
  // on backup, to detect audio return. One probe at a time, sequential per service.
  _startProbeLoop() {
    if (this._probeTimer) return;
    this._probeRunning = false;
    this._probeTimer = setInterval(async () => {
      if (this._probeRunning) return;
      if (!this.muxRunning) return;

      // Collect services currently on backup that have a main URI to probe
      const candidates = this.preset.services.filter(svc => {
        if (!svc.enabled || !svc.watchdog?.enabled) return false;
        const rt = this.serviceRuntime.get(svc.id);
        if (!rt || !rt.activeUri) return false;
        // "Back to main after (s)": no return before that delay since the switch, 0 = no automatic return
        // (as the watchdog's own return path; the probe returned as soon as audio came back before)
        const backSec = Number(svc.watchdog?.returnToMainAfterSec ?? 60);
        if (!(backSec > 0) || nowMs() - (rt.lastSwitchMs || 0) < backSec * 1000) return false;
        return rt.activeUri !== svc.input.uri && svc.input.uri;
      });
      if (!candidates.length) return;

      this._probeRunning = true;
      try {
        for (const svc of candidates) {
          if (!this.muxRunning) break;
          const rt = this.serviceRuntime.get(svc.id);
          if (!rt || rt.activeUri === svc.input.uri) continue; // already back on main

          const mainUri = svc.input.uri;

          // Audio probe — odr-audioenc with -s 15 exits on silence
          const probeKey = 'mux:probe-audioenc';
          if (this.pm.isRunning(probeKey)) await this.pm.stop(probeKey);
          this.logger.line('probe', `svc:${svc.id}: probing audio on ${mainUri}`);
          const cmd = buildProbeCommand(mainUri, svc.input.mode);
          this.pm.spawn(probeKey, cmd.bin, cmd.args);

          // Wait 17s: if probe still alive → audio present (-s 15 would have killed it on silence)
          await new Promise(resolve => setTimeout(resolve, 17000));
          if (!this.muxRunning) break;

          const audioDetected = this.pm.isRunning(probeKey);
          await this.pm.stop(probeKey);

          if (audioDetected) {
            this.logger.line('probe', `svc:${svc.id}: audio detected on ${mainUri} — switching back to main`);
            await Promise.race([
              this._switchServiceUri(svc, mainUri),
              new Promise((_, reject) => setTimeout(() => reject(new Error('switch timeout')), 5000))
            ]).catch(err => {
              this.logger.line('probe', `svc:${svc.id}: switch back failed: ${err.message}`, 'WARN');
            });
          } else {
            this.logger.line('probe', `svc:${svc.id}: no audio on ${mainUri} — still down`);
          }
        }
      } catch (err) {
        this.logger.line('probe', `error: ${err?.message || err}`, 'ERROR');
      } finally {
        this._probeRunning = false;
        this.pm.stop('mux:probe-audioenc').catch(() => {});
      }
    }, 5000);
    this.logger.line('probe', 'loop started');
  }

  _stopProbeLoop() {
    if (this._probeTimer) {
      clearInterval(this._probeTimer);
      this._probeTimer = null;
      this.logger.line('probe', 'loop stopped');
    }
    this.pm.stop('mux:probe-audioenc').catch(() => {});
  }

  async _switchServiceUri(svc, newUri) {
    // Per-service lock to prevent concurrent switches
    const lockKey = `switch:${svc.id}`;
    if (this._switchLocks.has(lockKey)) {
      this.logger.line(`svc:${svc.id}`, `[failover] switch SKIPPED — lock active`);
      return;
    }

    const rt = this.serviceRuntime.get(svc.id);
    if (!rt) return;

    const prevUri = rt.activeUri || svc.input.uri;
    this._switchLocks.set(lockKey, true);
    try {
      this.logger.line(`svc:${svc.id}`, `[failover] switch: ${prevUri} => ${newUri}`);

      // Stop current audioenc (padenc stays alive)
      this.logger.line(`svc:${svc.id}`, `[failover] stopping audioenc...`);
      await this.pm.stop(`svc:${svc.id}:audioenc`);
      this.logger.line(`svc:${svc.id}`, `[failover] audioenc stopped`);

      rt.activeUri = newUri;
      // "Back to main after" counts from the real switch: a restart on the same stream (a backup that
      // crashes in a loop) no longer pushes it back — else the probe never checked main again
      if (newUri !== prevUri) rt.lastSwitchMs = nowMs();
      rt.status = 'RESTARTING';

      // Rebuild audioenc command with new URI
      const motDirAbs = this._resolveMotDir(svc);
      const mtaPath = this._getMtaPath(svc);
      const codecArgs = this._getCodecArgs(svc.audio?.codec);
      const audioCmd = buildAudioEncCommand({
        svc: { ...svc, audio: { ...svc.audio, codecArgs } },
        activeUri: newUri,
        mtaPath,
        // same stream: the buffered audio is kept (gain change, crash restart); new stream: back on air after 3 s
        dropoutFifo: this._dropoutFifo(svc, newUri, DROPOUT_SWITCH_PREFILL_SEC)
      });

      this.logger.line(`svc:${svc.id}`, `[failover] spawn: ${audioCmd.bin} ... ${newUri}`);
      rt.encLastError = null;   // the error shown is the one of the encoder now running
      this.pm.spawn(`svc:${svc.id}:audioenc`, audioCmd.bin, audioCmd.args, {
        cwd: motDirAbs,
        onStderr: (text) => {
          const lvl = parseAudioLevel(text);
          if (lvl && rt) rt.audioLevels = lvl;
          const errLine = encoderErrorLine(text);
          if (errLine && rt) rt.encLastError = errLine;
        },
        onExit: () => { if (rt) rt.encExitMs = nowMs(); }
      });

      rt.lastStartMs = nowMs();
      rt.encWasAlive = true;
      rt.status = (rt.consecutiveCrashes || 0) >= ENC_LOOP_CRASHES ? 'ERROR' : 'RUNNING';   // restart loop: stays ERROR
      if (newUri === svc.input.uri && prevUri !== newUri) this._logRecovery('services', `svc:${svc.id}`, `[failover] switch OK — now on ${newUri} (${svc.identity?.ps8 || svc.id} back on its main stream)`);
      else this.logger.line(`svc:${svc.id}`, `[failover] switch OK — now on ${newUri}`);
    } catch (err) {
      this.logger.line(`svc:${svc.id}`, `[failover] switch FAILED: ${err.message}`, 'ERROR');
      rt.status = 'ERROR';
      throw err;
    } finally {
      this._switchLocks.delete(lockKey);
    }
  }
}
