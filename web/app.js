const $ = (sel) => document.querySelector(sel);

const svcTableBody = $('#svcTable tbody');
const dlg = $('#dlgService');
const dlgLogs = $('#dlgLogs');
const dlgMux = $('#dlgMux');
const dlgManageLogos = $('#dlgManageLogos');
const fileImportAll = $('#fileImportAll');
const fileImportService = $('#fileImportService');
const fileUploadLogo = $('#fileUploadLogo');

const TAB_ORDER = ['general','audio','metadata','linking'];
let activeTab = 'general';
let activeLogTab = 'all';

let STATE = null;
let editingId = null;
// Fields the server only accepts while the mux is stopped. Editing them ON AIR = Stop → save → Start.
const MUX_RESTART_FIELDS = ['f_pi','f_ps8','f_ps16','f_bitrate','f_prot','f_sr','f_zbuf','f_zpre','f_codec','f_lang','f_pty','f_ch','f_padsize','f_slideshow','f_direct_port','f_edi_transport','f_linking_json'];
// .mux fields saved ON AIR 'for the next multiplex restart' (STATE.pendingMux = server appState._pendingMux,
// { id: { 'dab.bitrateKbps': 96, … } }): form field and label. The services keep their on-air values until then.
const PENDING_MUX_UI = {
  enabled: [null, 'On air'],
  'identity.ps8': ['f_ps8', 'PS8'], 'identity.ps16': ['f_ps16', 'PS16'], 'identity.pty': ['f_pty', 'PTY'], 'identity.languageHex': ['f_lang', 'Language'],
  'dab.bitrateKbps': ['f_bitrate', 'Bitrate'], 'dab.protectionLevel': ['f_prot', 'Protection'], 'dab.eepMode': [null, 'EEP'], 'dab.padSize': ['f_padsize', 'PAD size'],
  'pad.sls.enabled': ['f_slideshow', 'Slideshow'], 'audio.sampleRateHz': ['f_sr', 'Sample rate'], 'audio.codec': ['f_codec', 'Codec'], 'audio.channels': ['f_ch', 'Channels'],
  'input.zmqBuffer': ['f_zbuf', 'ZMQ buffer'], 'input.zmqPrebuffering': ['f_zpre', 'ZMQ prebuffering'], 'input.ediTransport': ['f_edi_transport', 'EDI transport'],
  'network.ediOutputTcp.port': ['f_direct_port', 'Input port'], 'ui.order': [null, 'Position'],
  linking: ['f_linking_json', 'Linking'], 'input.mode': ['f_src', 'Input type']
};
const pendingMuxOf = (id) => (id && STATE?.pendingMux?.[id]) || null;
// service order after the restart (drag & drop ON AIR waits too: the order sets sub_1…sub_N)
const plannedOrderOf = (s) => pendingMuxOf(s.id)?.['ui.order'] ?? s.ui?.order ?? 0;
// services whose place changes with the new order: [svc, position now, position after the restart]
function movedServices() {
  const all = STATE?.preset?.services || [];
  const air = new Map([...all].sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0)).map((s, i) => [s.id, i + 1]));
  return [...all].sort((a, b) => plannedOrderOf(a) - plannedOrderOf(b)).map((s, i) => [s, air.get(s.id), i + 1]).filter(([, a, b]) => a !== b);
}
const pathGet = (o, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
// Multiplex as it will be after the restart (waiting changes included): ON / OFF and CU of a service, total CU
const plannedOn = (s) => { const ch = pendingMuxOf(s.id); return ch && 'enabled' in ch ? ch.enabled !== false : s.enabled !== false; };
function plannedCuOf(s) {
  const ch = pendingMuxOf(s.id) || {};
  if (!('dab.bitrateKbps' in ch) && !('dab.protectionLevel' in ch)) return s.cu ?? 0;
  return estimateCu(ch['dab.bitrateKbps'] ?? s.dab?.bitrateKbps, ch['dab.protectionLevel'] ?? s.dab?.protectionLevel, s.dab?.eepMode || 'A');
}
const plannedTotalCu = () => (STATE?.preset?.services || []).reduce((a, s) => a + (plannedOn(s) ? plannedCuOf(s) : 0), 0)
  + (STATE?.preset?.capacity?.dataCu || 0);
const hasPendingMux = () => Boolean(STATE?.muxRunning && Object.keys(STATE?.pendingMux || {}).length);
// the service as it will be after the restart (edit form)
function withPendingMux(service) {
  const ch = pendingMuxOf(service?.id);
  if (!ch) return service;
  const s = structuredClone(service);
  for (const [p, v] of Object.entries(ch)) {
    if (p === 'enabled') continue;   // ON / OFF waiting: the form still edits the service as it is on air
    const ks = p.split('.');
    let cur = s;
    for (const k of ks.slice(0, -1)) cur = (cur[k] = cur[k] && typeof cur[k] === 'object' ? cur[k] : {});
    cur[ks[ks.length - 1]] = v;
  }
  delete s.cu;   // recomputed from the waiting bitrate / protection
  return s;
}
// Name and PTY: ON AIR the server sends them to the running odr-dabmux (remote control), no restart asked;
// if it cannot, they wait for the next restart like the other fields (PATCH answer: liveApplied / liveError)
const LIVE_MUX_FIELDS = ['f_ps8', 'f_ps16', 'f_pty'];
let restartSnapshot = null;   // field values when the edit dialog opened ON AIR (null otherwise)
// + the kind of .mux input of the source: encoder ↔ ZMQ / EDI direct asks for a restart, GStreamer ↔ VLC does not
const muxInputKind = (mode) => (['ZMQ', 'EDI'].includes(String(mode || '').toUpperCase()) ? String(mode).toUpperCase() : 'ENC');
const restartFieldValues = () => [...MUX_RESTART_FIELDS.map((id) => document.getElementById(id)?.value ?? ''), muxInputKind(document.getElementById('f_src')?.value)];
const restartFieldsChanged = () => Boolean(restartSnapshot && STATE?.muxRunning
  && STATE.preset?.services?.find((s) => s.id === editingId)?.enabled !== false   // OFF service: not in the .mux, saved without restart
  && restartFieldValues().some((v, i) => v !== restartSnapshot[i] && !LIVE_MUX_FIELDS.includes(MUX_RESTART_FIELDS[i])));
// Fields whose ON AIR change restarts only this service's encoder (setService: source / URI, gain, drift)
const ENC_RESTART_FIELDS = ['f_src', 'f_uri', 'f_gain', 'f_drift', 'f_dropbuf', 'f_aes67_format', 'f_aes67_rate', 'f_aes67_ch', 'f_aes67_iface'];
let encRestartSnapshot = null;   // same lifetime as restartSnapshot
const encRestartFieldValues = () => ENC_RESTART_FIELDS.map((id) => document.getElementById(id)?.value ?? '');
const encRestartFieldsChanged = () => {
  if (!encRestartSnapshot || !STATE?.muxRunning) return false;
  const svc = STATE.preset?.services?.find((s) => s.id === editingId);
  if (svc?.enabled === false) return false;   // OFF service: no encoder running
  const isDirect = (v) => v === 'ZMQ' || v === 'EDI';
  if (isDirect(encRestartSnapshot[0]) || isDirect($('#f_src')?.value)) return false;   // no encoder
  return encRestartFieldValues().some((v, i) => v !== encRestartSnapshot[i]);
};
function updateRestartWarn() {
  const mux = restartFieldsChanged();
  document.getElementById('dlgRestartWarn')?.classList.toggle('hidden', !mux);
  document.getElementById('dlgEncRestartWarn')?.classList.toggle('hidden', mux || !encRestartFieldsChanged());
}
let selectedServiceId = null;  // Track selected service for export
let logoManagingServiceId = null;  // Track service for logo management
let LOGS_TEXT = '';
let draggedRow = null;  // Track dragged row for reordering
let showRawOutput = false;   // toggle DEBUG lines in logs
let pwdDialogShown = false;  // auto-open password dialog once
let activeServiceFilter = ''; // filter logs by service ID
let durationTimer = null;    // 1-second interval for ON AIR duration
let _updateInfo = null;      // cached result of /api/update/check
// odr-dabmux input buffer stats (from /api/mux/stats, fetched at most every 5s while ON AIR)
let MUX_STATS = null;
let _muxStatsAt = 0;
const _bufLastGlitchAt = new Map();  // service id -> last time dabmux underruns increased
// Underruns after start-up (audio gaps on air) of the last 10 min, kept by the server's watchdog
// (svc.runtime.underrunEvents [{ t, n }], reset at each Start): survives a page reload. The badge goes
// away UR_WINDOW_MS after the last underrun, dimmed once none came for UR_QUIET_MS.
const UR_WINDOW_MS = 10 * 60000;
const UR_QUIET_MS = 60000;
function urBadge(svc) {
  const now = Date.now();
  const h = (svc.runtime?.underrunEvents || []).filter((e) => now - e.t < UR_WINDOW_MS);
  const n = h.reduce((a, e) => a + (Number(e.n) || 0), 0);
  if (!n || !STATE?.muxRunning) return '';
  const last = Math.max(...h.map((e) => e.t));
  const quiet = now - last >= UR_QUIET_MS;
  const tip = `${n} underrun${n > 1 ? 's' : ''} of the mux input in the last ${UR_WINDOW_MS / 60000} min: audio gaps on air — the input does not deliver its data in time. `
    + (quiet ? `None for ${Math.floor((now - last) / 60000)} min: the badge goes away ${UR_WINDOW_MS / 60000} min after the last one.` : 'Still rising.') + ' Details: Sys. info › mux buffers and the Logs.';
  return ` <span class="ur-badge${quiet ? ' quiet' : ''}" title="${esc(tip)}">⚠ ${n}</span>`;
}
const BUF_GLITCH_WINDOW_MS = 30000;
// After mux Start, buffers fill up and dabmux reports start-up underruns / NoData: each input shows a
// neutral STARTING tag (no warning, no alarm) until its underruns have stopped rising for
// BUF_SETTLE_MS (adaptive: ~10-15 s for a fast stream), at most BUF_STARTUP_MS after Start.
const BUF_STARTUP_MS = 60000;
const BUF_SETTLE_MS = 5000;     // = one clean stats reading (stats are read every 5 s)
const _bufStartAct = new Map();   // service id -> last start-up activity (underrun rise / NoData / first reading)
const _bufSettled = new Set();    // service ids whose start-up is over (settled on a clean reading)
// ZMQ/EDI direct inputs: dabmux only knows the audio levels the external encoder sends (ZMQ header,
// EDI ODRa TAG). An encoder that sends none leaves the peaks at -90 dB and dabmux reports "Silence".
// Ids whose input reported a level above -90 dB since Start: never seen = no level info, not silence.
const _levelsSeen = new Set();
const isDirectId = (id) => ['ZMQ', 'EDI'].includes(String(STATE?.preset?.services?.find((s) => s.id === id)?.input?.mode || '').toUpperCase());
let _bufStartFor = 0;             // muxSinceMs these belong to (new Start = reset)
const muxStartingUp = () => Boolean(STATE?.muxRunning && STATE.muxSinceMs && Date.now() - STATE.muxSinceMs < BUF_STARTUP_MS);
const inputStarting = (id) => muxStartingUp() && !_bufSettled.has(id);
const BUF_STATES = {
  Streaming: ['ok', 'BUFFER OK'], Unstable: ['warn', 'UNSTABLE'], Silence: ['warn', 'SILENCE'], NoData: ['err', 'NO DATA'],
};
function bufTag(inp, always = false) {
  if (!inp) return '';
  if (inp.starting && inp.state !== 'Streaming') {
    const tip = `Mux just started: buffers are filling up, start-up underruns are normal (dabmux: ${inp.state}). Ends once underruns stop rising for ${BUF_SETTLE_MS / 1000} s (at most ${BUF_STARTUP_MS / 1000} s after Start).`;
    return `<span class="buf-tag pend" title="${esc(tip)}">STARTING</span>`;
  }
  let [cls, label] = BUF_STATES[inp.state] || ['', String(inp.state || '?').toUpperCase()];
  // dabmux keeps "Unstable" for minutes after old glitches (e.g. start-up prebuffering):
  // with no new underrun in BUF_GLITCH_WINDOW_MS the input is healthy → show it as BUFFER OK
  if (inp.state === 'Unstable' && !inp.recentGlitch) [cls, label] = BUF_STATES.Streaming;
  if (inp.noLevels) [cls, label] = BUF_STATES.Streaming;   // external encoder sends no audio levels
  if (!always && !label) return '';
  const d = inp.underrunsDelta > 0 ? ` (+${inp.underrunsDelta})` : '';
  const note = inp.state === 'Unstable' && !inp.recentGlitch ? ` (past glitches only, no new underruns in the last ${BUF_GLITCH_WINDOW_MS / 1000} s)`
    : inp.noLevels ? ' (the external encoder sends no audio levels: no VU meter, silence cannot be detected)' : '';
  const tip = `Mux input: ${inp.state}${note} · fill ${inp.minFill}–${inp.maxFill} · underruns ${inp.underruns}${d} · overruns ${inp.overruns} · peak ${inp.peakLeft}/${inp.peakRight} dBFS`;
  return `<span class="buf-tag ${cls}" title="${esc(tip)}">${label}${d ? ' ▲' : ''}</span>`;
}
// ON AIR edits saved but not yet applied (rt.pendingRestart from setService)
const PENDING_LABELS = { gainDb: 'audio gain', encoderBufferMs: 'encoder buffer', driftComp: 'drift compensation', channels: 'channels', pty: 'PTY', languageHex: 'language', enabled: 'enabled' };
function pendingTag(rt) {
  const keys = rt?.pendingRestart;
  if (!keys?.length) return '';
  const tip = `Saved, not applied yet: ${keys.map((k) => PENDING_LABELS[k] || k).join(', ')} — takes effect at the next mux Start (or when this encoder restarts)`;
  return `<span class="buf-tag pend" title="${esc(tip)}">PENDING</span>`;
}
// Server load for the "System" card (/api/system/load: /proc only, cheap), at most every 5 s
let SYS_LOAD = null;
let _sysLoadAt = 0;
function maybeFetchSysLoad() {
  if (Date.now() - _sysLoadAt < 5000) return;
  _sysLoadAt = Date.now();
  api('/api/system/load').then((d) => { SYS_LOAD = d; render(); }).catch(() => { /* best-effort */ });
}
function maybeFetchMuxStats() {
  if (!STATE?.muxRunning) { MUX_STATS = null; return; }
  if (Date.now() - _muxStatsAt < 5000) return;
  _muxStatsAt = Date.now();
  api('/api/mux/stats').then((st) => {
    const prev = MUX_STATS?.inputs || {};
    if (_bufStartFor !== STATE.muxSinceMs) {
      _bufStartAct.clear(); _bufSettled.clear(); _levelsSeen.clear(); _bufStartFor = STATE.muxSinceMs;
      // page reloaded during the start-up minute: inputs already settled for this Start stay settled
      try {
        const kept = JSON.parse(sessionStorage.getItem('dabcast.bufSettled') || 'null');
        if (kept?.for === STATE.muxSinceMs) for (const id of kept.ids || []) _bufSettled.add(id);
      } catch { /* storage blocked */ }
    }
    const now = Date.now();
    for (const [id, inp] of Object.entries(st.inputs || {})) {
      if (prev[id] && Number.isFinite(inp.underruns)) inp.underrunsDelta = inp.underruns - prev[id].underruns;
      if (inputStarting(id)) {
        // still starting: underruns are expected. Settles only on a clean reading (no new underrun,
        // not NoData) at least BUF_SETTLE_MS after the last start-up activity.
        const active = !(inp.underrunsDelta >= 0) || inp.underrunsDelta > 0 || inp.state === 'NoData';
        if (active) _bufStartAct.set(id, now);
        else if (now - (_bufStartAct.get(id) ?? 0) >= BUF_SETTLE_MS) {
          _bufSettled.add(id);
          try { sessionStorage.setItem('dabcast.bufSettled', JSON.stringify({ for: STATE.muxSinceMs, ids: [..._bufSettled] })); } catch { /* storage blocked */ }
        }
      } else if (inp.underrunsDelta > 0) _bufLastGlitchAt.set(id, now);   // settled: a new underrun is a real glitch
      inp.starting = inputStarting(id);
      // last underrun seen by this page or by the server's watchdog (kept across a page reload)
      const urEv = STATE.preset?.services?.find((s) => s.id === id)?.runtime?.underrunEvents;
      const lastUr = Math.max(_bufLastGlitchAt.get(id) || 0, ...(urEv || []).map((e) => e.t));
      inp.recentGlitch = now - lastUr < BUF_GLITCH_WINDOW_MS;
      if (Number(inp.peakLeft) > -90 || Number(inp.peakRight) > -90) _levelsSeen.add(id);
      inp.noLevels = inp.state === 'Silence' && !_levelsSeen.has(id) && isDirectId(id);
    }
    MUX_STATS = st;
    recordLevels(st);
    render();
    if (dlgLevels?.open) renderLevels();
  }).catch(() => { /* stats are best-effort */ });
}
// DLS / DL+ of the ZMQ/EDI direct inputs, decoded by the server from the mux output (/api/direct/meta),
// fetched at most every 5 s while ON AIR with at least one direct service ON. Display only.
let DIRECT_META = null;
let _directMetaAt = 0;
function maybeFetchDirectMeta() {
  const any = STATE?.muxRunning && (STATE.preset?.services || []).some((s) => s.enabled !== false && ['ZMQ', 'EDI'].includes(String(s.input?.mode || '').toUpperCase()));
  if (!any) { DIRECT_META = null; return; }
  if (Date.now() - _directMetaAt < 5000) return;
  _directMetaAt = Date.now();
  api('/api/direct/meta').then((d) => { DIRECT_META = d; render(); }).catch(() => { /* best-effort */ });
}
// { dls, artist, title } read from the multiplex for a direct service, null when nothing decoded yet
const directMeta = (svc) => (STATE?.muxRunning ? DIRECT_META?.services?.[svc.id] : null) || null;
// Audio format on air { codec, sampleRateHz, channels }: the service's settings, or for a ZMQ / EDI direct input the
// one read from the multiplex (external encoder), null while not known — never the unused settings of the preset
const audioOf = (svc) => (['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase()) ? directMeta(svc)?.audio || null
  : { codec: svc.audio?.codec || 'HE-AAC v1', sampleRateHz: svc.audio?.sampleRateHz ?? 48000, channels: svc.audio?.channels ?? 2 });

// v1.4 table view prefs (display only — never written to ui.order)
// compact by default on phones (≤ 820 px, same limit as the mobile layout) until the user picks Full / Compact
let _arrowsMuxRun = null;   // muxRunning + muxSinceMs seen at the last render (box '↑↓ move' reset on a change)
// arrows: ↑ / ↓ move the selected service (box '↑↓ move', off by default: else they scroll the page)
const VIEW = { q: '', sort: 'order', compact: Boolean(window.matchMedia?.('(max-width: 820px)').matches), arrows: false };
try { Object.assign(VIEW, JSON.parse(localStorage.getItem('dabcast.view') || '{}'), { q: '' }); } catch { /* ignore */ }
function saveView() { try { localStorage.setItem('dabcast.view', JSON.stringify({ sort: VIEW.sort, compact: VIEW.compact, arrows: VIEW.arrows })); } catch { /* ignore */ } }
function viewSort(list) {
  const key = {
    ps: (s) => (s.identity?.ps8 || '').toLowerCase(),
    pid: (s) => String(s.id || '').toUpperCase(),
    bitrate: (s) => -(s.dab?.bitrateKbps ?? 0),
    cu: (s) => -(s.cu ?? 0),
    port: (s) => s.network?.ediOutputTcp?.port ?? 0,
  }[VIEW.sort];
  if (!key) return list;
  return [...list].sort((a, b) => { const x = key(a), y = key(b); return x < y ? -1 : x > y ? 1 : 0; });
}
function viewMatch(svc) {
  const q = VIEW.q.trim().toLowerCase();
  if (!q) return true;
  return [svc.identity?.ps8, svc.identity?.ps16, svc.id].some((v) => String(v || '').toLowerCase().includes(q));
}
/** @type {Map<string, {files: string[], index: number, key: string}>} slide rotation state per service */
const slideRotation = new Map();

// DAB Band III frequency table (Hz)
const DAB_FREQ_TABLE = {
  '5A': 174928000, '5B': 176640000, '5C': 178352000, '5D': 180064000,
  '6A': 181936000, '6B': 183648000, '6C': 185360000, '6D': 187072000,
  '7A': 188928000, '7B': 190640000, '7C': 192352000, '7D': 194064000,
  '8A': 195936000, '8B': 197648000, '8C': 199360000, '8D': 201072000,
  '9A': 202928000, '9B': 204640000, '9C': 206352000, '9D': 208064000,
  '10A': 209936000, '10B': 211648000, '10C': 213360000, '10D': 215072000,
  '11A': 216928000, '11B': 218640000, '11C': 220352000, '11D': 222064000,
  '12A': 223936000, '12B': 225648000, '12C': 227360000, '12D': 229072000,
  '13A': 230784000, '13B': 232496000, '13C': 234208000, '13D': 235776000,
  '13E': 237488000, '13F': 239200000
};

// ETSI EN 300 401 — EEP-A / EEP-B CU calculation
function estimateCu(bitrateKbps, protectionLevel = 3, eepMode = 'A') {
  const br = Number(bitrateKbps) || 0;
  const pl = Number(protectionLevel);

  if (eepMode === 'B') {
    switch (pl) {
      case 1: return Math.ceil(27 * br / 32);
      case 2: return Math.ceil(21 * br / 32);
      case 3: return Math.ceil(18 * br / 32);
      case 4: return Math.ceil(15 * br / 32);
      default: return Math.ceil(18 * br / 32);
    }
  }

  switch (pl) {
    case 1: return Math.ceil(12 * br / 8);
    case 2: return br;
    case 3: return Math.ceil(6 * br / 8);
    case 4: return Math.ceil(4 * br / 8);
    default: return Math.ceil(6 * br / 8);
  }
}

function updateCuPreview() {
  const bitrate = Number($('#f_bitrate')?.value || 0);
  const protection = Number($('#f_prot')?.value || 3);
  const cu = estimateCu(bitrate, protection, 'A');
  const cuEl = $('#f_cu');
  if (cuEl) cuEl.value = String(cu);
  updateCuImpact();
}
// Multiplex capacity once this service has the CU shown (the edited service counted once)
function updateCuImpact() {
  const el = $('#cuImpact');
  if (!el || !STATE?.preset) return;
  const cu = Number($('#f_cu')?.value) || 0;
  const max = STATE.preset.capacity?.maxCu ?? 864;
  // ON AIR with changes waiting for a restart: the multiplex as it will be after it (the edited service as in the form)
  const planned = hasPendingMux();
  const isOn = (s) => (planned ? plannedOn(s) : s.enabled !== false);
  const others = STATE.preset.services.filter((s) => isOn(s) && s.id !== editingId).reduce((t, s) => t + (planned ? plannedCuOf(s) : (s.cu ?? 0)), 0)
    + (STATE.preset.capacity?.dataCu ?? 0);   // the SPI data service takes room too
  const svc = editingId ? STATE.preset.services.find((s) => s.id === editingId) : null;
  const counted = svc ? isOn(svc) : !STATE.muxRunning;   // a service added ON AIR arrives OFF
  const total = others + (counted ? cu : 0);
  el.textContent = `mux ${total} / ${max}${planned ? ' after restart' : ''}${counted ? '' : ' (OFF, not counted)'}${total > max ? ' — exceeded' : ''}`;
  el.title = counted ? 'Capacity units used by the multiplex with this service' : 'This service is OFF: its CU are not counted in the multiplex';
  el.classList.toggle('over', total > max);
}
// The PAD is reserved in every AU: HE-AAC (v1/v2) = 25 AU/s at 48 kHz, 16.7 at 32 kHz; AAC-LC = twice that.
// 'AAC-LC' passes no flag, so odr-audioenc chooses: HE-AAC v2 below 56 kbps, HE-AAC 56–80, AAC-LC from 88.
function padAuPerSec(codec, bitrate, sampleRate) {
  const lc = String(codec).includes('AAC-LC') && bitrate >= 88;
  return (sampleRate === 32000 ? 50 / 3 : 25) * (lc ? 2 : 1);
}
// odr-padenc accepts 6 (short X-PAD) or 8–196 bytes and exits on any other size.
// 0 turns the PAD off: odr-audioenc then sends no DLS and no slides.
function padSizeValid(pad) {
  return Number.isInteger(pad) && (pad === 0 || pad === 6 || (pad >= 8 && pad <= 196));
}
// Below 24 kbps odr-audioenc can drop the PAD (no DLS, no slides) when the AAC frame has no room left.
// Measured: never sent at 8 kbps; at 16 kbps only with HE-AAC v2 or mono ('AAC-LC' passes no flag:
// odr-audioenc then takes HE-AAC v2 in stereo) — issue #88. 8 kbps HE-AAC v1 stereo is refused by the
// server (undecodable superframes).
function lowBitratePadWarning(bitrate, codec, channels) {
  if (bitrate > 0 && bitrate <= 8) return '⚠ At 8 kbps the PAD is not sent: no DLS and no slides on receivers';
  if (bitrate > 8 && bitrate <= 16 && channels === 2 && codec === 'HE-AAC v1 (SBR)') {
    return '⚠ At 16 kbps in stereo with HE-AAC v1, the PAD is not sent (no DLS, no slides): choose HE-AAC v2, or mono';
  }
  return '';
}
// 8 / 16 kbps (issue #88): what works, shown under the bitrate as soon as it is chosen (measured with
// odr-audioenc + odr-dabmux + dablin: 8 kbps HE-AAC v1 stereo is undecodable and refused by the server)
function updateLowRateNote() {
  const el = $('#lowRateNote');
  if (!el) return;
  const bitrate = Number($('#f_bitrate')?.value) || 0;
  const v1Stereo = $('#f_codec')?.value === 'HE-AAC v1 (SBR)' && Number($('#f_ch')?.value || 2) === 2;
  let msg = '';
  if (srcIsDirect()) msg = '';   // codec of the external encoder: not known here
  else if (bitrate === 8) {
    msg = (v1Stereo ? '⚠ 8 kbps: HE-AAC v1 in stereo cannot be decoded by receivers — choose HE-AAC v2, or mono (saving is refused otherwise). ' : '8 kbps: ')
      + 'speech-grade audio, and no DLS and no slides at this bitrate.';
  } else if (bitrate === 16) {
    msg = v1Stereo ? '⚠ 16 kbps with HE-AAC v1 in stereo: no DLS and no slides — choose HE-AAC v2, or mono, to send the DLS.'
      : '16 kbps: with this codec the DLS gets through.';
  }
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
  el.classList.toggle('over', v1Stereo && (bitrate === 8 || bitrate === 16));
}
for (const id of ['f_bitrate', 'f_codec', 'f_ch']) $(`#${id}`)?.addEventListener('change', updateLowRateNote);
// Slide sending speed for a PAD size, shared by the form help and the PAD column of the table (estimate:
// a typical 12 kB cover must arrive within the time it stays on air = logo / cover alternation, max 60 s)
function padSlideEstimate(pad, bitrate, codec, sampleRate, logoEvery) {
  const bps = pad * padAuPerSec(codec, bitrate, sampleRate);
  // slides only use the X-PAD part: 2 bytes per AU are F-PAD (short X-PAD 6 → 4 bytes)
  const slideBps = (pad - 2) * (bps / pad);
  const t = (kb) => Math.max(1, Math.round(kb * 1024 / slideBps));
  const limit = logoEvery > 0 ? Math.min(logoEvery, 60) : 60;
  return { bps, slideBps, t, limit, tooSlow: t(12) > limit };
}
// PAD column: orange text + reason when the PAD is not sent or too small for the slideshow ('' = fine)
function padRowWarning(svc) {
  const pad = svc.dab?.padSize ?? 58;
  if (!padSizeValid(pad) || pad === 0) return '';
  const bitrate = Number(svc.dab?.bitrateKbps) || 0;
  const lowWarn = lowBitratePadWarning(bitrate, svc.audio?.codec || '', Number(svc.audio?.channels) || 2);
  if (lowWarn) return lowWarn;
  if (svc.pad?.sls?.enabled === false) return '';
  // logos only (no cover can come: not JSON, not Stream + web cover): each logo is sent whole, no deadline
  const mode = svc.metadata?.mode;
  if (!(mode === 'JSON' || mode === 'PUSH' || (mode === 'STREAM' && svc.metadata?.coverLookup === 'web'))) return '';
  const e = padSlideEstimate(pad, bitrate, svc.audio?.codec || '', Number(svc.audio?.sampleRateHz) || 48000, Number(svc.metadata?.logoEverySec ?? 40));
  return e.tooSlow ? `⚠ PAD too small for the slideshow (estimate): a 12 kB cover needs ≈ ${e.t(12)} s, longer than the ${e.limit} s it stays on air — receivers rarely get a whole picture` : '';
}
// PAD size → bitrate taken from the audio, and slide sending speed
function updatePadHelp() {
  const el = $('#padHelp');
  if (!el) return;
  const raw = String($('#f_padsize')?.value ?? '').trim();
  const pad = Number(raw);
  el.title = '';
  if (raw === '' || srcIsDirect()) { el.textContent = ''; el.classList.remove('over'); return; }
  if (!padSizeValid(pad)) {
    el.textContent = 'Invalid size: odr-padenc accepts 0 (PAD off), 6 or 8 to 196 bytes';
    el.classList.add('over');
    return;
  }
  if (pad === 0) {
    el.textContent = 'PAD off: no DLS and no slides on receivers, the whole bitrate goes to the audio';
    el.classList.remove('over');
    return;
  }
  const lowWarn = lowBitratePadWarning(Number($('#f_bitrate')?.value) || 0, $('#f_codec')?.value || '', Number($('#f_ch')?.value) || 2);
  if (lowWarn) {
    el.textContent = lowWarn;
    el.classList.add('over');
    return;
  }
  if ($('#f_slideshow')?.value === '0') {
    el.textContent = 'Slideshow off: only DLS / DL+ text uses the PAD, unused PAD bytes go back to the audio';
    el.classList.remove('over');
    return;
  }
  const bitrate = Number($('#f_bitrate')?.value) || 0;
  const logoEvery = Number($('#f_json_logoevery')?.value ?? 40);
  const { bps, slideBps, t, limit, tooSlow } = padSlideEstimate(pad, bitrate, $('#f_codec')?.value || '', Number($('#f_sr')?.value) || 48000, logoEvery);
  const padKbps = bps * 8 / 1000;
  const share = bitrate ? padKbps / bitrate : 0;
  const rate = bitrate
    ? `PAD ≈ ${padKbps.toFixed(1)} kbps (${Math.round(share * 100)} %) → ≈ ${Math.max(0, bitrate - padKbps).toFixed(0)} kbps left for audio · `
    : '';
  // a cover that takes longer than the logo / cover alternation (or a track) rarely arrives whole
  el.textContent = `${rate}≈ ${(slideBps / 1024).toFixed(1)} kB/s for slides: 5 kB logo ≈ ${t(5)} s, 15 kB cover ≈ ${t(15)} s`
    + (tooSlow ? ` — ⚠ PAD too small for the slideshow: a 12 kB cover needs ≈ ${t(12)} s, longer than the ${limit} s it stays on air, so receivers rarely get a whole picture. Use a PAD of ${pad <= 8 ? '24' : 'a larger size'} or more, or Slideshow: Disabled (DLS only)` : '');
  el.classList.toggle('over', share > 0.2 || tooSlow);
  el.title = tooSlow ? 'The slideshow needs a larger PAD: with this size the pictures are sent too slowly to arrive whole'
    : share > 0.2 ? 'The PAD takes a large share of the bitrate: a smaller PAD leaves more for the audio' : '';
}
$('#f_padsize')?.addEventListener('input', updatePadHelp);
for (const id of ['f_bitrate', 'f_codec', 'f_sr', 'f_ch', 'f_slideshow']) $(`#${id}`)?.addEventListener('change', updatePadHelp);
// PS8 / PS16 character counters
function updatePsCounts() {
  for (const [id, max] of [['ps8', 8], ['ps16', 16]]) {
    const el = $(`#${id}Count`);
    if (el) el.textContent = `${($(`#f_${id}`)?.value || '').length} / ${max}`;
  }
  // Live hint of the PS8 ⊂ PS16 rule (still enforced on save by validateServiceForm)
  const c16 = $('#ps16Count');
  const bad = shortLabelMismatch($('#f_ps8')?.value.trim(), $('#f_ps16')?.value.trim());
  if (c16) {
    if (bad) c16.textContent = `⚠ PS8 not in PS16 · ${c16.textContent}`;
    c16.classList.toggle('over', bad);
    c16.title = bad ? 'PS16 must contain all characters of PS8, in the same order (spaces and upper / lower case included)' : '';
  }
  // Live hint for the PI: 4 hex digits, not used by another service (still checked on save)
  const piHint = $('#piHint');
  if (piHint) {
    const raw = $('#f_pi')?.value.trim() || '';
    const pi = normalizePiValue(raw);
    const dup = pi && STATE?.preset?.services?.find((s) => s.id !== editingId && normalizePiValue(s.identity?.pi || s.id) === pi);
    const msg = !raw ? '' : !pi ? '⚠ 4 hex digits (0-9, A-F)' : dup ? `⚠ already used by ${dup.identity?.ps8 || dup.id}` : '';
    piHint.textContent = msg;
    piHint.classList.toggle('over', Boolean(msg));
  }
}
['f_pi', 'f_ps8', 'f_ps16'].forEach((id) => document.getElementById(id)?.addEventListener('input', updatePsCounts));
// Failover block: silence / return only matter when switching to the backup is on
function updateFailoverVisibility() {
  const mode = $('#f_src')?.value;
  if (mode === 'ZMQ' || mode === 'EDI') return;   // whole block hidden by updateSourceVisibility
  const on = $('#f_switch')?.value === '1';
  for (const id of ['f_thresh_row', 'f_return_row']) {
    const el = document.getElementById(id);
    // sound card: the silence threshold also stops / restarts the encoder when switching is off
    if (el) el.style.display = on || (id === 'f_thresh_row' && (mode === 'ALSA' || mode === 'AES67')) ? '' : 'none';
  }
}
$('#f_switch')?.addEventListener('change', updateFailoverVisibility);
// 'Test' next to the main / backup stream URLs (server-side check, read-only)
document.querySelectorAll('[data-test-url]').forEach((btn) => btn.addEventListener('click', async () => {
  const id = btn.dataset.testUrl;
  const out = $(`#${id}_test`);
  const url = ($(`#${id}`)?.value || '').trim();
  if (!out) return;
  if (!url) { out.textContent = 'Enter a URL first'; out.className = 'field-note err'; return; }
  btn.disabled = true;
  out.textContent = 'Testing…';
  out.className = 'field-note';
  try {
    const r = await api('/api/streams/test', { method: 'POST', body: JSON.stringify({ url }) });
    out.className = `field-note ${r.ok === true ? 'ok' : r.ok === false ? 'err' : ''}`;
    // ICY title sent by the stream (what STREAM mode would put in the DLS)
    const title = r.ok === true || r.ok === null
      ? (r.title ? `<span class="stream-title">♪ ${esc(r.title)}</span>`
        : `<span class="stream-notitle">no title${r.icyMeta ? ' (empty ICY title)' : ' (no ICY metadata in this stream)'}</span>`)
      : '';
    out.innerHTML = `${esc(r.message)}${title ? `<br>${title}` : ''}`;
  } catch (err) {
    out.textContent = err.message || String(err);
    out.className = 'field-note err';
  } finally {
    btn.disabled = false;
  }
}));

// Anti-dropout buffer on: odr-audioenc reads its FIFO (already at the PC clock pace), -D is never passed —
// the drift option is greyed out (value kept, used again if the buffer is turned off)
function syncDriftWithBuffer() {
  const sel = document.getElementById('f_drift');
  const row = document.getElementById('f_drift_row');
  if (!sel || !row) return;
  if (row.dataset.title == null) row.dataset.title = row.title || '';
  const buffered = Number(document.getElementById('f_dropbuf')?.value || 0) > 0;
  sel.disabled = buffered;
  row.style.opacity = buffered ? '0.5' : '';
  row.title = buffered ? 'No effect while the anti-dropout buffer is on: the buffer already keeps the encoder on the real-time clock.' : row.dataset.title;
}

const srcIsDirect = () => ['ZMQ', 'EDI'].includes($('#f_src')?.value);
// Encoding card: a ZMQ / EDI direct input arrives already encoded, codec / sample rate / channels / PAD do nothing
// (values kept). Bitrate and protection are shown in the Audio source tab only (f_direct_*, same values).
// Slideshow greyed too: its saved value is still written into the .mux (announcement only, the pictures come from the encoder).
function syncCodingDirect() {
  const direct = srcIsDirect();
  $('#codingDirectNote')?.classList.toggle('hidden', !direct);
  for (const id of ['f_codec', 'f_sr', 'f_padsize', 'f_slideshow']) { const el = document.getElementById(id); if (el) el.disabled = direct; }
  $('#f_ch').disabled = direct || $('#f_codec').value === 'HE-AAC v2 (PS)';
  for (const [id, directId] of [['f_bitrate', 'f_direct_bitrate'], ['f_prot', 'f_direct_prot']]) {
    document.getElementById(id).closest('label').classList.toggle('hidden', direct);
    document.getElementById(directId).value = document.getElementById(id).value;   // changed in the General tab before the switch
  }
  updateLowRateNote();
  updatePadHelp();
  applyMetaFold();
}
function updateSourceVisibility() {
  syncCodingDirect();
  const mode = $('#f_src')?.value;
  const isDirect = mode === 'ZMQ' || mode === 'EDI';
  // Metadata tab: text settings are not used for direct inputs (DLS / DL+ / slides from the remote encoder)
  $('#metaDirectNote')?.classList.toggle('hidden', !isDirect);
  for (const id of ['f_meta_mode', 'f_cover_lookup', 'f_dlplus_enabled', 'f_json_default_dls', 'f_default_dls', 'f_json_url', 'f_json_interval', 'f_json_artist', 'f_json_title', 'f_json_dls', 'f_json_sls', 'f_json_start', 'f_json_duration', 'f_json_trackmax', 'f_json_logoevery', 'f_logo_rotate']) {
    const el = document.getElementById(id);
    if (el) el.disabled = isDirect;
  }
  updateMetaModeVisibility();   // mode buttons follow the disabled state
  updateFailoverVisibility();
  const encoderRowIds = ['f_gain_row', 'f_uri_row', 'f_thresh_row', 'f_return_row', 'f_switch_row', 'f_backup_row', 'f_swap_row', 'f_failover_card'];
  for (const id of encoderRowIds) {
    const el = document.getElementById(id);
    if (el) el.style.display = isDirect ? 'none' : '';
  }
  $('#btnSwap').style.display = '';
  const driftRow = document.getElementById('f_drift_row');
  if (driftRow) driftRow.style.display = (mode === 'VLC' || mode === 'GSTREAMER') ? '' : 'none';
  syncDriftWithBuffer();
  const dropRow = document.getElementById('f_dropbuf_row');   // anti-dropout buffer: web streams (sound card / AES67: their web backup)
  if (dropRow) dropRow.style.display = isDirect ? 'none' : '';
  const directRowIds = ['f_direct_port_row', 'f_direct_bitrate_row', 'f_direct_prot_row'];
  for (const id of directRowIds) {
    const el = document.getElementById(id);
    if (el) el.style.display = isDirect ? '' : 'none';
  }
  const ediTrRow = document.getElementById('f_edi_transport_row');
  if (ediTrRow) ediTrRow.style.display = mode === 'EDI' ? '' : 'none';
  // Sound card (ALSA): the "stream" is a capture device; no backup stream / failover (encoder restart only)
  // AES67 (RTP multicast, address:port in the main field + format row) is handled as a sound card:
  // no ICY title, no Test, backup = web stream, silence threshold stops the encoder
  const isAes67 = mode === 'AES67';
  const isAlsa = mode === 'ALSA' || isAes67;
  $('#f_aes67_row')?.style.setProperty('display', isAes67 ? '' : 'none');
  if ($('#f_uri_label')) $('#f_uri_label').textContent = isAes67 ? 'AES67 multicast address:port' : isAlsa ? 'Sound card (ALSA device)' : 'Main stream';
  if ($('#f_uri')) $('#f_uri').placeholder = isAes67 ? '239.69.1.2:5004' : isAlsa ? 'plughw:1,0' : 'http://...';
  document.querySelector('[data-test-url="f_uri"]')?.style.setProperty('display', isAlsa ? 'none' : '');
  $('#f_alsa_detect')?.style.setProperty('display', isAlsa && !isAes67 ? '' : 'none');
  $('#f_alsa_check')?.style.setProperty('display', isAlsa && !isAes67 ? '' : 'none');
  if (isAlsa && $('#f_meta_mode')?.value === 'STREAM') { $('#f_meta_mode').value = 'NONE'; updateMetaModeVisibility(); }
  else updateMetaModeVisibility();   // the Stream (ICY) button follows the source
  if (isAlsa) {
    $('#f_uri_test').textContent = '';
    $('#btnSwap').style.display = 'none';   // a card and a web stream cannot be swapped (restart buttons stay)
    // silence threshold = how long the card may stay silent before the switch (or the restart): always shown
    const th = document.getElementById('f_thresh_row');
    if (th) th.style.display = '';
  }
  // backup player: "Same as main" is not possible for a sound card (its backup is a web stream)
  const sameOpt = $('#f_backup_mode')?.querySelector('option[value=""]');
  if (sameOpt) {
    sameOpt.disabled = isAlsa;
    if (isAlsa && !$('#f_backup_mode').value) $('#f_backup_mode').value = 'GSTREAMER';
  }
  // a card's silence threshold: 30 s rather than the 10 s default of the streams
  if (isAlsa && $('#f_thresh') && String($('#f_thresh').value) === '10') $('#f_thresh').value = '30';
}
// 'Detect' (sound card source): the capture devices of the server, click one to use it
$('#f_alsa_detect')?.addEventListener('click', async () => {
  const out = $('#f_uri_test');
  out.className = 'field-note';
  out.textContent = 'Looking for sound cards…';
  try {
    const { devices } = await api('/api/audio/devices');
    if (!devices.length) { out.textContent = 'No sound card that can record was found on the server.'; return; }
    out.innerHTML = devices.map((d) => `<a href="#" data-alsa="${esc(d.device)}">${esc(d.device)}</a> — ${esc(d.card)} · ${esc(d.name)} <span class="muted">(${esc(d.hw)})</span>`).join('<br>');
  } catch (err) {
    out.textContent = err.message || String(err);
    out.className = 'field-note err';
  }
});
// 'Check' (sound card source): the card exists on the server, can record, is it already open
async function checkAlsaDevice(device) {
  return api('/api/audio/check', { method: 'POST', body: JSON.stringify({ device }) });
}
$('#f_alsa_check')?.addEventListener('click', async () => {
  const out = $('#f_uri_test');
  const device = ($('#f_uri').value || '').trim();
  if (!device) { out.className = 'field-note err'; out.textContent = 'Enter a sound card first (or use Detect).'; return; }
  try {
    const r = await checkAlsaDevice(device);
    out.className = r.ok === false ? 'field-note err' : 'field-note';
    out.textContent = `${r.ok === false ? '✗' : r.ok ? (r.busy ? '⚠' : '✓') : 'ℹ'} ${r.message}`;
  } catch (err) {
    out.className = 'field-note err';
    out.textContent = err.message || String(err);
  }
});
$('#f_uri_test')?.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-alsa]');
  if (!a) return;
  e.preventDefault();
  $('#f_uri').value = a.dataset.alsa;
});

// EBU Latin character set (ETSI EN 300 401, Annex A):
// ASCII printable (0x20-0x7E) + accented European characters
const DAB_LABEL_INVALID_RE = /[^\x20-\x7EÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿŒœŠšŽžŸ]/g;

function attachDabLabelFilter(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => {
    const before = el.value;
    const after = before.replace(DAB_LABEL_INVALID_RE, '');
    if (before !== after) {
      const pos = el.selectionStart - (before.length - after.length);
      el.value = after;
      el.setSelectionRange(Math.max(0, pos), Math.max(0, pos));
    }
  });
}

['f_ps8', 'f_ps16', 'm_short', 'm_label'].forEach(attachDabLabelFilter);

function showToast(msg, type = 'error') {
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  document.body.appendChild(el);
  // the messages still shown move up: one above the other, never on top of each other
  for (const t of document.querySelectorAll('.toast')) if (t !== el) t.style.marginBottom = `${(parseFloat(t.style.marginBottom) || 0) + el.offsetHeight + 8}px`;
  setTimeout(() => el.classList.add('show'), 10);
  setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 400); }, 5000);
}

async function api(path, opts) {
  const headers = { 'Content-Type': 'application/json' };
  const res = await fetch(path, {
    headers,
    ...opts
  });
  if (res.status === 401) {
    const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.replace(`/login.html?next=${encodeURIComponent(next)}`);
    throw new Error('Authentication required');
  }
  if (!res.ok) {
    const t = await res.text();
    let msg = t || `HTTP ${res.status}`;
    try {
      const j = JSON.parse(t);
      if (j.detail) msg = j.detail;
      else if (j.error) msg = j.error;
    } catch { /* not JSON */ }
    throw new Error(msg);
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) return res.json();
  return res.text();
}

function badge(status) {
  const s = (status || 'UNKNOWN').toUpperCase();
  let cls = 'pill';
  if (s.includes('RUN')) cls += ' ok';
  else if (s.includes('WARN')) cls += ' warn';
  else if (s.includes('START')) cls += ' warn';
  else if (s.includes('STOP')) cls += ' off';
  return `<span class="${cls}">${s}</span>`;
}

// Text written again only when it changes: the page is refreshed every 2.5 s, and writing the same (English)
// text made the translation change it back each time — on an iPhone the scrolled page moved up and down.
function setText(el, text) {
  if (!el || el._text === text) return;
  el._text = text;
  el.textContent = text;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;','\'':'&#39;'}[c]));
}

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function readConfigFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const text = String(reader.result || '');
        const data = JSON.parse(text);
        resolve(data);
      } catch (err) {
        reject(new Error('Invalid file format (JSON expected)'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsText(file);
  });
}

// PTY cell of the services table: name from the dialog's PTY list ("10 - Pop Music" → "Pop Music")
function ptyCell(pty) {
  const n = Number.isInteger(Number(pty)) ? Number(pty) : 10;
  const full = document.querySelector(`#f_pty option[value="${n}"]`)?.textContent || String(n);
  const name = full.replace(/^\d+\s*-\s*/, '');
  return `<span title="PTY ${esc(full)}">${esc(name)}</span>`;
}
// Language column: short code of the DAB language (ETSI TS 101 756 table 9), full name on hover
const LANG_CODE = { '0x00': '—', '0x01': 'SQ', '0x02': 'BR', '0x03': 'CA', '0x04': 'HR', '0x05': 'CY', '0x06': 'CS', '0x07': 'DA', '0x08': 'DE', '0x09': 'EN',
  '0x0A': 'ES', '0x0B': 'EO', '0x0C': 'ET', '0x0D': 'EU', '0x0E': 'FO', '0x0F': 'FR', '0x10': 'FY', '0x11': 'GA', '0x12': 'GD', '0x13': 'GL', '0x14': 'IS',
  '0x15': 'IT', '0x16': 'SE', '0x17': 'LA', '0x18': 'LV', '0x19': 'LB', '0x1A': 'LT', '0x1B': 'HU', '0x1C': 'MT', '0x1D': 'NL', '0x1E': 'NO', '0x1F': 'OC',
  '0x20': 'PL', '0x21': 'PT', '0x22': 'RO', '0x23': 'RM', '0x24': 'SR', '0x25': 'SK', '0x26': 'SL', '0x27': 'FI', '0x28': 'SV', '0x29': 'TR', '0x2A': 'VLS',
  '0x2B': 'WA', '0x40': 'BG♪', '0x41': 'ZU', '0x42': 'VI', '0x43': 'UZ', '0x44': 'UR', '0x45': 'UK', '0x46': 'TH', '0x47': 'TE', '0x48': 'TT', '0x49': 'TA',
  '0x4A': 'TG', '0x4B': 'SW', '0x4C': 'SRN', '0x4D': 'SO', '0x4E': 'SI', '0x4F': 'SN', '0x50': 'SH', '0x51': 'RUE', '0x52': 'RU', '0x53': 'QU', '0x54': 'PS',
  '0x55': 'PA', '0x56': 'FA', '0x57': 'PAP', '0x58': 'OR', '0x59': 'NE', '0x5A': 'ND', '0x5B': 'MR', '0x5C': 'MO', '0x5D': 'MS', '0x5E': 'MG', '0x5F': 'MK',
  '0x60': 'LO', '0x61': 'KO', '0x62': 'KM', '0x63': 'KK', '0x64': 'KN', '0x65': 'JA', '0x66': 'ID', '0x67': 'HI', '0x68': 'HE', '0x69': 'HA', '0x6A': 'GN',
  '0x6B': 'GU', '0x6C': 'EL', '0x6D': 'KA', '0x6E': 'FF', '0x6F': 'PRS', '0x70': 'CV', '0x71': 'ZH', '0x72': 'MY', '0x73': 'BG', '0x74': 'BN', '0x75': 'BE',
  '0x76': 'BM', '0x77': 'AZ', '0x78': 'AS', '0x79': 'HY', '0x7A': 'AR', '0x7B': 'AM' };
function langCell(hex) {
  const h = String(hex || '0x0F').toUpperCase().replace(/^0X/, '0x');
  const full = document.querySelector(`#f_lang option[value="${h}"]`)?.textContent || h;
  return `<span title="Language ${esc(full)}">${esc(LANG_CODE[h] || h)}</span>`;
}
function streamDot(isActive, hasUri, isOnAir, isWarn = false, warnTitle = 'Unstable') {
  if (!hasUri) return '';
  const cls = isActive ? (isWarn ? 'dot warn' : 'dot ok') : (isOnAir ? 'dot err' : 'dot');
  const title = isActive ? (isWarn ? warnTitle : 'Playing') : (isOnAir ? 'Offline' : 'Standby');
  return `<span class="${cls}" title="${title}"></span>`;
}

// ZMQ/EDI direct inputs have no local odr-audioenc (whose stderr feeds rt.audioLevels):
// use the input peaks measured by odr-dabmux (dBFS, /api/mux/stats), mapped to the same
// 0–6 bar scale as odr-audioenc's level() (2 dB per step, '!' clip from -1 dBFS).
function dbToVuBar(db) {
  if (!Number.isFinite(db) || db <= -90) return { n: 0, clip: false };
  const vu = Math.floor(27 + db);
  const idx = vu < 26 ? Math.max(Math.floor(vu / 2), 0) : Math.min(vu - 13, 13);
  return { n: Math.min(Math.ceil(idx / 2), 6), clip: idx >= 13 };
}
function muxPeakLevels(inp) {
  if (!inp || !Number.isFinite(inp.peakLeft)) return null;
  const l = dbToVuBar(inp.peakLeft), r = dbToVuBar(inp.peakRight);
  return { left: l.n, right: r.n, clipLeft: l.clip, clipRight: r.clip };
}

// Audio levels assistant: odr-dabmux input peaks sampled every 5 s (maybeFetchMuxStats) while this
// page is open, over a sliding window. Display + suggestion only — a gain is saved on an explicit click.
let LEVEL_WINDOW_MS = 5 * 60 * 1000;   // analysis window, chosen in the dialog (5 / 15 / 30 min)
try { LEVEL_WINDOW_MS = (Number(localStorage.getItem('dabcast.levelWindowMin')) || 5) * 60000; } catch { /* ignore */ }
// Highest peak allowed before encoding: AAC (and SBR even more) raises the decoded peaks by 1-3 dB,
// so a source peaking at -1 dBFS can clip in the receiver (crackles). -3 dBFS keeps that margin.
const LEVEL_MAX_PEAK_DB = -3;
const LEVEL_MIN_OVER = 3;   // fewer samples than this above the margin = isolated peaks
const LEVEL_MIN_SAMPLES = 12;     // ≈ 1 min of audio before suggesting a gain
const LEVEL_SILENCE_DB = -40;     // quiet passages / silence are not counted
const _levelSamples = new Map();  // svc id -> { key, list: [{ t, db }] }
// a measurement is valid for one gain and one source (new measurement after a gain change or a main/backup switch)
const levelKey = (svc) => `${svc.audio?.gainDb ?? 0}|${svc.runtime?.activeUri ?? ''}`;
function recordLevels(st) {
  if (!STATE?.preset) return;
  const now = Date.now();
  for (const [id, inp] of Object.entries(st.inputs || {})) {
    const svc = STATE.preset.services.find((s) => s.id === id);
    if (!svc || inp.starting) continue;   // start-up peaks are not representative
    // saved gain not applied yet: the audio still has the old gain → do not mix the two
    if (svc.runtime?.pendingRestart?.includes('gainDb')) { _levelSamples.delete(id); continue; }
    const key = levelKey(svc);
    let rec = _levelSamples.get(id);
    if (!rec || rec.key !== key) { rec = { key, list: [], clips: [] }; _levelSamples.set(id, rec); }
    // odr-audioenc clip indicator ('!' of its level meter) seen at this sample: encoder input saturated
    const al = svc.runtime?.audioLevels;
    if (al?.clipLeft || al?.clipRight) rec.clips.push(now);
    while (rec.clips.length && now - rec.clips[0] > LEVEL_WINDOW_MS) rec.clips.shift();
    const db = Math.max(Number(inp.peakLeft), Number(inp.peakRight));
    // slow peak = dabmux maximum over a longer window: the 5 s samples alone miss the real peaks
    const slow = Math.max(Number(inp.peakLeftSlow), Number(inp.peakRightSlow));
    if (Number.isFinite(db) && db > LEVEL_SILENCE_DB) rec.list.push({ t: now, db, slow: Number.isFinite(slow) ? slow : db });
    while (rec.list.length && now - rec.list[0].t > LEVEL_WINDOW_MS) rec.list.shift();
  }
}
function levelStats(svc) {
  const rec = _levelSamples.get(svc.id);
  const list = rec && rec.key === levelKey(svc) ? rec.list : [];
  if (!list.length) return { n: 0 };
  const v = list.map((x) => x.db).sort((a, b) => a - b);
  const pct = (q) => v[Math.min(v.length - 1, Math.floor(q * v.length))];
  const max = Math.max(v[v.length - 1], ...list.map((x) => x.slow));
  const over = v.filter((db) => db > LEVEL_MAX_PEAK_DB).length;   // 5 s samples above the margin
  return { n: v.length, median: pct(0.5), p95: pct(0.95), max, over, minutes: (list[list.length - 1].t - list[0].t) / 60000, clips: rec.clips?.length || 0 };
}
// New gain (dB) that brings the typical peak to the target. The highest peak measured (slow peak
// included) must stay at or below LEVEL_MAX_PEAK_DB (-3 dBFS, margin for the AAC overshoot), and
// a service whose encoder reported clipping always gets at least -2 dB.
// A boost is limited to +6 dB per step (measure again after applying).
const LEVEL_MAX_BOOST_DB = 6;
function suggestGain(curGain, st, target) {
  // isolated peaks (no encoder clipping, fewer than LEVEL_MIN_OVER samples above the margin): they
  // forbid a boost but do not force a reduction (a quiet station is not made quieter for one peak)
  const isolated = !st.clips && (st.over ?? 0) < LEVEL_MIN_OVER;
  const headroom = isolated ? Math.max(0, LEVEL_MAX_PEAK_DB - st.max) : LEVEL_MAX_PEAK_DB - st.max;
  let delta = Math.min(target - st.median, headroom, LEVEL_MAX_BOOST_DB);
  if (st.clips) delta = Math.min(delta, -2);
  // clipping (peaks flattened at 0 dBFS): the real level is unknown → remove the whole added boost
  if (st.max > -1 && curGain > 0) delta = Math.min(delta, -curGain);
  if (Math.abs(delta) < 1) return null;   // close enough
  const g = Math.round((curGain + delta) * 2) / 2;
  return Math.max(-20, Math.min(20, g));
}

// Level meters of the services table: vuMeter() writes the structure only (same HTML whatever the level, so
// render() never rewrites the cell); the levels go to METER and a 10 Hz timer draws them with meter ballistics:
// instant rise, slow fall (METER_FALL), peak segment held METER_HOLD_MS then falling, clipping kept red 2 s.
// Page only: nothing more asked to the server.
const METER = new Map();   // `${id}:0|1` → { target, disp, peak, peakAt, clipUntil, drawn }
const METER_FALL = 3;      // level units (0-6) per second: full scale → 0 in 2 s
const METER_PEAK_FALL = 2;
const METER_HOLD_MS = 1500;
function meterTarget(id, levels) {
  const now = Date.now();
  [[levels?.left, levels?.clipLeft], [levels?.right, levels?.clipRight]].forEach(([v, clip], ch) => {
    const k = `${id}:${ch}`;
    const m = METER.get(k) || { target: 0, disp: 0, peak: 0, peakAt: 0, clipUntil: 0, drawn: '' };
    m.target = Math.max(0, Math.min(6, Number(v) || 0));
    if (clip) { m.clipUntil = now + 2000; m.clipAt = now; }
    METER.set(k, m);
  });
}
function vuMeter(audioLevels, id) {
  if (id) meterTarget(id, audioLevels);
  const row = (label, ch) => `<div class="vu-row"><span class="vu-label">${label}</span><div class="vu-cvbox"><canvas class="vu-cv" data-ch="${ch}" width="0" height="0"></canvas></div></div>`;
  return `<div class="vu">${audioLevels?.mono ? row('M', 0) : row('L', 0) + row('R', 1)}</div>`;
}
// drawn in a canvas: no style / class change in the page (an inline style change made Chrome recompute the
// style of the whole page at every frame, through a :has([style…]) rule of style.css)
const METER_COLORS = { off: '#262c3a', blue: '#3d8fe6', yellow: '#f1c40f', orange: '#f39c12', red: '#e74c3c', silent: '#4a3a14' };
// clipping LED (last 3 px of each channel) lit for METER_CLIP_LED_MS after the last clipping; silence = the
// unlit segments drawn amber once the service sends no level for METER_SILENCE_MS (both channels at 0)
const METER_CLIP_LED_MS = 10000;
const METER_SILENCE_MS = 10000;
const METER_SILENCE_GRACE_MS = 30000;   // after Start: buffers filling (anti-dropout buffer up to 20 s)
const METER_SIL = new Map();             // id → time since which every channel is at 0
// LED segments in whole screen pixels, all the same size: rounded one by one, a browser zoom or a scaled
// screen (90 %, 125 %…) made gaps of uneven width, and a column of fractional width a stretched picture
function ledPitch(cssPitch, dpr) {
  const gap = Math.max(1, Math.round(dpr));
  const pitch = Math.max(gap + 2, Math.round(cssPitch * dpr));
  return { pitch, lit: pitch - gap };
}
function ledSize(cv, dpr) {   // screen pixels the canvas really covers: [width, height]
  const b = cv.getBoundingClientRect();
  return [Math.round(b.right * dpr) - Math.round(b.left * dpr), Math.round(b.bottom * dpr) - Math.round(b.top * dpr)];
}
function meterDraw(cv, m, n, p, clip, led, silent) {
  const ctx = cv.getContext('2d');
  const { pitch, lit: segW } = ledPitch(4, m.dpr);
  const total = Math.max(1, Math.floor((cv.width - pitch) / pitch));   // the last one is kept for the clipping LED
  ctx.clearRect(0, 0, cv.width, cv.height);
  for (let i = 0; i < total; i++) {
    const f = (i + 0.5) / total;
    const lit = i < n || i === p - 1;
    // 3 zones as broadcast peak meters: blue, yellow (the top 2 of odr-audioenc's 6 steps), red only on clipping
    ctx.fillStyle = !lit ? (silent ? METER_COLORS.silent : METER_COLORS.off) : f < 0.66 ? METER_COLORS.blue : clip && f >= 0.83 ? METER_COLORS.red : METER_COLORS.yellow;
    ctx.fillRect(i * pitch, 0, segW, cv.height);
  }
  ctx.fillStyle = led ? METER_COLORS.red : METER_COLORS.off;
  ctx.fillRect(cv.width - segW, 0, segW, cv.height);
}
let _meterLast = Date.now(), _meterTwAt = 0;
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.5, (now - _meterLast) / 1000);
  _meterLast = now;
  if (document.hidden || !METER.size) return;
  const cells = new Map();
  for (const td of svcTableBody.querySelectorAll('tr[data-service-id] td.col-level')) cells.set(td.parentElement.dataset.serviceId, td);
  const remeasure = now - _meterTwAt > 2000;   // canvas widths read again every 2 s (column width follows the table)
  if (remeasure) _meterTwAt = now;
  // silence per service: every channel at 0 for METER_SILENCE_MS, ON AIR past the start-up, service ON —
  // whatever its encoder status (running on silence, stopped, restarting: no sound on air either way);
  // a ZMQ / EDI direct input only once it sent a level (an encoder may send none: not silence)
  const silentIds = new Set();
  for (const [id, td] of cells) {
    const svc = STATE?.preset?.services?.find((x) => x.id === id);
    const zero = !(METER.get(`${id}:0`)?.target > 0) && !(METER.get(`${id}:1`)?.target > 0);
    if (!zero) METER_SIL.delete(id); else if (!METER_SIL.has(id)) METER_SIL.set(id, now);
    const watched = STATE?.muxRunning && now - (STATE.muxSinceMs || 0) > METER_SILENCE_GRACE_MS && svc?.enabled !== false
      && (!isDirectId(id) || _levelsSeen.has(id));
    if (watched && zero && now - METER_SIL.get(id) >= METER_SILENCE_MS) silentIds.add(id);
    const c0 = METER.get(`${id}:0`)?.clipAt || 0, c1 = METER.get(`${id}:1`)?.clipAt || 0;
    const tip = silentIds.has(id) ? `No audio since ${new Date(METER_SIL.get(id)).toLocaleTimeString()}`
      : Math.max(c0, c1) && now - Math.max(c0, c1) < METER_CLIP_LED_MS ? `Clipping at ${new Date(Math.max(c0, c1)).toLocaleTimeString()}` : '';
    if ((td._tip || '') !== tip) { td._tip = tip; td.title = tip; }   // changes only when the state changes
  }
  for (const [k, m] of METER) {
    const [id, ch] = [k.slice(0, k.lastIndexOf(':')), k.slice(k.lastIndexOf(':') + 1)];
    const td = cells.get(id);
    if (!td) { METER.delete(k); METER_SIL.delete(id); continue; }
    m.disp = m.target >= m.disp ? m.target : Math.max(m.target, m.disp - METER_FALL * dt);
    if (m.disp >= m.peak) { m.peak = m.disp; m.peakAt = now; }
    else if (now - m.peakAt > METER_HOLD_MS) m.peak = Math.max(m.disp, m.peak - METER_PEAK_FALL * dt);
    const clip = now < m.clipUntil;
    const cv = td.querySelector(`.vu-cv[data-ch="${ch}"]`);
    if (!cv) continue;
    if (cv !== m.cv || remeasure) {
      const dpr = window.devicePixelRatio || 1, [w, h] = ledSize(cv, dpr);
      if (cv !== m.cv || w !== m.tw || h !== m.th || dpr !== m.dpr) { m.cv = cv; m.tw = w; m.th = h; m.dpr = dpr; m.drawn = ''; cv.width = w; cv.height = h; }
    }
    // whole segments (4 px: 3 lit + 1 gap); m.tw = width in screen pixels
    const seg = (v) => Math.ceil(((v / 6) * m.tw) / ledPitch(4, m.dpr).pitch - 0.01);
    const n = seg(m.disp), p = seg(m.peak);
    const led = Boolean(m.clipAt) && now - m.clipAt < METER_CLIP_LED_MS;
    const silent = silentIds.has(id);
    const key = `${n}|${p}|${clip}|${led}|${silent}|${m.tw}`;
    if (key === m.drawn || !m.tw) continue;
    m.drawn = key;
    meterDraw(cv, m, n, p, clip, led, silent);
  }
}, 100);

// Level bars every 0.5 s (/api/levels: odr-audioenc levels kept by the server) while ON AIR and the page is
// visible; /api/state still brings them every 2.5 s. Encoder services only: ZMQ / EDI direct inputs keep
// the dabmux peaks of /api/mux/stats. The levels go to the meters (meterTarget), the cell is not rewritten.
let FAST_LEVELS = null, _fastLvBusy = false;
function fastLevelOf(svc) {
  return (FAST_LEVELS && Date.now() - FAST_LEVELS.at < 2000 && FAST_LEVELS.levels[svc.id]) || svc.runtime?.audioLevels;
}
setInterval(async () => {
  if (_fastLvBusy || document.hidden || !STATE?.muxRunning) return;
  _fastLvBusy = true;
  try {
    const r = await api('/api/levels');
    FAST_LEVELS = { at: Date.now(), levels: r.levels || {} };
    if (!r.muxRunning) return;
    for (const svc of STATE.preset.services) {
      if (['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase())) continue;
      meterTarget(svc.id, fastLevelOf(svc));
    }
  } catch { /* next tick */ } finally { _fastLvBusy = false; }
}, 500);

function normalizePiValue(pi) {
  const trimmed = String(pi || '').trim();
  const hex = trimmed.replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
  return hex.toUpperCase();
}

function showServiceError(message) {
  const el = $('#svcError');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

function validateServiceForm() {
  const errors = [];
  const piInput = $('#f_pi').value.trim();
  const normalizedPi = normalizePiValue(piInput);
  if (!normalizedPi) errors.push('Program identifier (PI) must be hexadecimal!');

  const ps8 = $('#f_ps8').value.trim();
  const ps16 = $('#f_ps16').value.trim();
  if (ps8.length > 8) errors.push('PS8 must contain at most 8 characters.');
  if (ps16.length > 16) errors.push('PS16 must contain at most 16 characters.');
  if (ps8 && ps16 && shortLabelMismatch(ps8, ps16)) {
    errors.push('PS16 must contain all characters from PS8.');
  }

  const bitrate = Number($('#f_bitrate').value);
  const allowed = STATE.allowedBitratesKbps || [];
  if (!allowed.includes(bitrate)) errors.push('Bitrate not allowed.');

  const codec = $('#f_codec').value;
  const channels = Number($('#f_ch').value || 2);
  if (codec === 'HE-AAC v2 (PS)' && channels !== 2) {
    errors.push('HE-AAC v2 (PS) requires stereo mode (2 channels).');
  }

  const padRaw = String($('#f_padsize').value ?? '').trim();
  if (padRaw !== '' && !padSizeValid(Number(padRaw))) {
    errors.push('PAD size must be 0 (PAD off), 6 or 8 to 196 bytes.');
  }

  return { errors, normalizedPi };
}

// Same rule as odr-dabmux (DabLabel::setFIG1ShortLabel): each character of the short label, spaces and
// upper / lower case included, found in the label in the same order. Spaces and case used to be ignored
// here: odr-dabmux then refused the .mux ("short label ... is not subset of label") and the whole
// multiplex stopped.
function shortLabelMismatch(ps8, ps16) {
  const short = String(ps8 || '');
  const long = String(ps16 || '');
  if (!short || !long) return false;
  let pos = 0;
  for (const ch of short) {
    const idx = long.indexOf(ch, pos);
    if (idx === -1) return true;
    pos = idx + 1;
  }
  return false;
}

function formatDuration(ms) {
  const totalSec = Math.floor(ms / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d)}:${pad(h)}:${pad(m)}:${pad(s)}`;
}

function updateDuration() {
  if (!STATE || !STATE.muxSinceMs) return;
  const el = $('#onAirDuration');
  if (!el) return;
  const elapsed = Date.now() - STATE.muxSinceMs;
  el.textContent = formatDuration(Math.max(0, elapsed));
}

// v1.4 stats cards — derived only from existing /api/state fields
function sysCard(card) {
  const L = SYS_LOAD;
  if (!L) return card('System', '—', 'loading…', '');
  const cpu = Number.isFinite(L.cpuPct) ? L.cpuPct : null;
  const cls = cpu === null ? '' : cpu < 70 ? 'cap-ok' : cpu < 90 ? 'cap-warn' : 'cap-bad';
  const gb = (mb) => (mb / 1024).toFixed(1);
  const memUsed = L.memTotalMb && L.memAvailableMb != null ? L.memTotalMb - L.memAvailableMb : null;
  const memTxt = memUsed !== null ? `RAM ${gb(memUsed)}/${gb(L.memTotalMb)} G` : 'RAM —';
  const dk = L.disk;
  const diskCls = !dk ? '' : (dk.usedPct >= 95 || dk.freeGb < 2) ? 'sys-bad' : dk.usedPct >= 90 ? 'sys-warn' : '';
  const diskTxt = dk ? `<span class="${diskCls}">Disk ${dk.freeGb} G free</span>` : 'Disk —';
  const tip = `CPU ${cpu ?? '—'} % (${L.cores} cores) · RAM used ${memUsed ?? '—'} / ${L.memTotalMb ?? '—'} MB · `
    + (L.disk ? `Disk (data dir) ${L.disk.usedPct} % used, ${L.disk.freeGb} / ${L.disk.totalGb} GB free` : 'Disk —');
  return card('System', cpu === null ? '—' : `${Math.round(cpu)} % <span class="stat-unit">CPU</span>`,
    `<div class="stat-bar"><div class="stat-bar-fill ${cls}" style="width:${Math.min(cpu ?? 0, 100)}%"></div></div>${memTxt} · ${diskTxt}`,   // one line (full figures in the tooltip)
    cls, tip);
}
function renderStats(cap) {
  const el = $('#statsRow');
  if (!el) return;
  const all = STATE.preset.services || [];
  const enabled = all.filter((s) => s.enabled);
  const st = (s) => String(s.runtime?.status || 'UNKNOWN').toUpperCase();
  const running = enabled.filter((s) => st(s) === 'RUNNING').length;
  const warn = enabled.filter((s) => st(s) === 'WARNING').length;
  const err = STATE.muxRunning ? enabled.filter((s) => st(s) === 'ERROR' || st(s) === 'RESTARTING').length : 0;
  // ZMQ/EDI direct services carry their own DLS (external encoder): not counted here
  const isDirect = (s) => ['ZMQ', 'EDI'].includes(String(s.input?.mode || '').toUpperCase());
  const dlsBase = enabled.filter((s) => !isDirect(s));
  const dls = STATE.muxRunning ? dlsBase.filter((s) => s.runtime?.currentDls).length : 0;
  const sls = STATE.muxRunning ? dlsBase.filter((s) => s.runtime?.currentSlsUrl).length : 0;
  const ratio = cap.maxCu ? cap.totalCu / cap.maxCu : 0;
  const capCls = ratio < 0.8 ? 'cap-ok' : ratio <= 1.0 ? 'cap-warn' : 'cap-bad';
  const ens = STATE.settings.ensemble || {};
  const tx = STATE.settings.dabmux?.txMode || 'EASYDAB';
  // a HackRF on this server: its channel and frequency; otherwise the ECC (the TX mode said nothing useful)
  const hkOut = tx === 'NETWORK' ? (STATE.settings.dabmux?.outputs || []).find((o) => (o.type === 'hackrf' || o.type === 'sdr') && o.enabled !== false) : null;
  const block = hkOut ? hkOut.dabBlock : tx === 'HACKRF' ? (STATE.settings.dabmux?.hackrf?.dabBlock || '7A') : null;
  const muxSub = block
    ? `${esc(block)} · ${((DAB_FREQ_TABLE[block] || 0) / 1e6).toFixed(3)} MHz`
    : `ECC ${esc(String(ens.eccHex || '').replace(/^0x/i, ''))}`;
  const bufInputs = STATE.muxRunning && MUX_STATS?.inputs ? Object.values(MUX_STATS.inputs) : [];
  // healthy = Streaming, or Unstable with no recent underrun (dabmux keeps "Unstable" long after start-up)
  const settled = bufInputs.filter((i) => !(i.starting && i.state !== 'Streaming'));
  const bufStartingN = bufInputs.length - settled.length;
  const bufStarting = bufInputs.length > 0 && bufStartingN === bufInputs.length;
  const bufOk = settled.filter((i) => i.state === 'Streaming' || (i.state === 'Unstable' && !i.recentGlitch) || i.noLevels).length;
  const bufBad = settled.filter((i) => i.state === 'NoData' || (i.state === 'Silence' && !i.noLevels)).length;
  const bufUnstable = settled.filter((i) => i.state === 'Unstable' && i.recentGlitch).length;
  // ui-new.js: same list as its Active alarms panel (backup in use counted, one alarm per stopped service)
  const nxList = window.nxAlarms?.();
  const nxErr = nxList?.filter((a) => a.cls === 'err').length;
  const alarms = nxList ? nxList.length : warn + err + bufBad;
  // data-detail: the card in one line, shown under the compact grid of phones when the card is tapped
  const plain = (h) => String(h).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  const card = (title, val, sub, valCls = '', tip = '', attrs = '') =>
    `<div class="stat-card" data-stat="${esc(title)}" data-detail="${esc(`${title}: ${plain(val)} · ${plain(sub)}`)}"${tip ? ` title="${esc(tip)}"` : ''}${attrs}><div class="stat-title">${title}</div><div class="stat-val ${valCls}">${val}</div><div class="stat-sub">${sub}</div></div>`;
  const html = [
    card('Ensemble', esc(ens.label || '—'), `${esc(ens.idHex || '')} · ${muxSub}`, 'stat-val-sm'),
    card('Capacity', `${cap.totalCu}<span class="stat-of"> / ${cap.maxCu}<span class="stat-cu"> CU</span></span>`,
      `<div class="stat-bar"><div class="stat-bar-fill ${capCls}" style="width:${Math.min(ratio * 100, 100).toFixed(0)}%"></div></div>${Math.round(ratio * 100)} %${hasPendingMux() ? ` · <span class="stat-pending">→ ${plannedTotalCu()} after restart</span>` : cap.dataCu ? ` · audio ${cap.totalCu - cap.dataCu}, SPI ${cap.dataCu}` : ''}`, capCls,
      hasPendingMux() ? `On air now: ${cap.totalCu} CU${cap.dataCu ? ` (audio ${cap.totalCu - cap.dataCu}, SPI ${cap.dataCu})` : ''} · after the multiplex restart (changes waiting): ${plannedTotalCu()} / ${cap.maxCu} CU` : ''),
    card('Services', `${enabled.length}`, `enabled / ${all.length}`, ''),
    card('Encoders', STATE.muxRunning ? `${running}` : '—', STATE.muxRunning ? `running / ${enabled.length}` : 'off air', STATE.muxRunning && running === enabled.length ? 'cap-ok' : ''),
    card('Mux inputs', bufInputs.length ? `${bufOk} / ${bufInputs.length}` : '—',
      bufInputs.length ? (bufStarting ? 'starting · buffers filling' : `${bufStartingN ? `${bufStartingN} starting · ` : 'healthy · '}${bufUnstable} glitching · ${bufBad} no audio`) : (STATE.muxRunning ? (MUX_STATS?.error ? 'stats unavailable' : 'loading…') : 'off air'),
      bufInputs.length ? (bufStarting ? '' : bufBad ? 'cap-bad' : bufUnstable ? 'cap-warn' : 'cap-ok') : '',
      'Click: audio levels and gain suggestions', ' data-act="levels" role="button" tabindex="0"'),
    card('Metadata', STATE.muxRunning ? `${dls} / ${dlsBase.length}` : '—',
      STATE.muxRunning ? `DLS text · ${sls} cover art` : 'off air', STATE.muxRunning && dls === dlsBase.length ? 'cap-ok' : '',
      'DLS: enabled services currently sending a text (now playing or default text); ZMQ/EDI direct services send their own DLS and are not counted. Cover art: services currently sending a dynamic image (album cover from JSON/XML or SLS URL) — static logos are not counted.'),
    sysCard(card),
    card('Alarms', `${alarms}`, alarms ? (nxList ? `${alarms - nxErr} warning · ${nxErr} error` : `${warn} warning · ${err} error · ${bufBad} mux input`) : 'none', alarms ? ((nxList ? nxErr : err) ? 'cap-bad' : 'cap-warn') : 'cap-ok'),
  ].join('');
  if (el._last !== html) { el.innerHTML = html; el._last = html; }
  statDetailSync();
}
// Phones: a tap on a stat card shows its detail line under the grid (a 2nd tap closes it); the
// selection survives the refreshes. Mux inputs keeps its action (opens Levels).
let _statSel = '';
function statDetailSync() {
  const box = $('#statDetail');
  if (!box) return;
  const c = _statSel && $('#statsRow')?.querySelector(`.stat-card[data-stat="${CSS.escape(_statSel)}"]`);
  $('#statsRow')?.querySelectorAll('.stat-card').forEach((x) => x.classList.toggle('sel', x === c));
  box.textContent = c ? c.dataset.detail : '';
  box.classList.toggle('hidden', !c);
}
$('#statsRow')?.addEventListener('click', (e) => {
  const c = e.target.closest('.stat-card');
  if (!c || c.dataset.act || !window.matchMedia('(max-width: 820px)').matches) return;
  _statSel = _statSel === c.dataset.stat ? '' : c.dataset.stat;
  statDetailSync();
});

function render() {
  renderMuxSummary();
  if (!STATE) return;
  if (dlgPlayer?.open) renderPlayer();
  renderMiniPlayer();
  plAutoResume();   // first state after a reload: the player was playing → play again
  if (document.getElementById('dlgSlides')?.open) renderSlides();
  if (dlg?.open) { renderMetaLive(); renderDropoutLive(); }

  // Password change banner + lock UI
  const pwdBanner = $('#pwdBanner');
  const locked_pwd = !!STATE.mustChangePassword;
  if (pwdBanner) {
    pwdBanner.classList.toggle('hidden', !locked_pwd);
  }

  const lockableButtons = ['btnStop','btnAdd','btnBulk','btnMux','btnSpi','btnLevels','btnPlayer','btnLogs','btnTelegram',
    'btnExportConfig','btnImportAll','btnExportService','btnImportService','btnExportAllServices','btnDablin'];
  for (const id of lockableButtons) {
    const el = document.getElementById(id);
    if (el) el.disabled = locked_pwd;
  }
  // Docker: the Dablin window needs the server's desktop (none in a container) — the web player replaces it
  const dablinBtn = document.getElementById('btnDablin');
  if (dablinBtn) dablinBtn.style.display = STATE.docker ? 'none' : '';

  // Display software name in title, config file name in subtitle
  setText($('#muxName'), 'DABcast');
  const verEl = $('#appVersion');
  if (verEl && STATE.appVersion) verEl.textContent = `v${STATE.appVersion}`;
  // Update browser tab title
  if (STATE.appVersion) document.title = `DABcast v${STATE.appVersion}`;
  // Update badge
  const badgeEl = $('#updateBadge');
  if (badgeEl) {
    if (_updateInfo?.updateAvailable) {
      badgeEl.textContent = `↑ v${_updateInfo.latestVersion}`;
      badgeEl.classList.remove('hidden');
    } else {
      badgeEl.classList.add('hidden');
    }
  }
  // same condition: "1" on the Sys. info button (its update row is at the top of the window)
  const sysBadge = $('#sysUpdateBadge');
  if (sysBadge) {
    sysBadge.classList.toggle('hidden', !_updateInfo?.updateAvailable);
    sysBadge.title = _updateInfo?.updateAvailable ? `Update available: v${_updateInfo.latestVersion}` : '';
  }
  setText($('#muxSubtitle'), `IP: ${STATE.localIp || '127.0.0.1'}`);   // the outputs are on the Supervision and Multiplex pages

  // capacity hint (CU)
  const cap = STATE.preset.capacity || { totalCu: 0, maxCu: 864 };
  const ratio = cap.maxCu ? (cap.totalCu / cap.maxCu) : 0;

  const capEl = $('#capHint');
  if (capEl) {
    capEl.textContent = ratio > 1.0 ? `Capacity exceeded: ${cap.totalCu}/${cap.maxCu} CU — Start disabled` : '';
    capEl.classList.remove('cap-ok','cap-warn','cap-bad');
    if (ratio < 0.8) capEl.classList.add('cap-ok');
    else if (ratio <= 1.0) capEl.classList.add('cap-warn');
    else capEl.classList.add('cap-bad');
  }

  // top bar CU gauge
  const gaugeText = $('#cuGaugeText');
  const gaugeFill = $('#cuGaugeFill');
  if (gaugeText) {
    gaugeText.textContent = `CU: ${cap.totalCu} / ${cap.maxCu}`;
    gaugeText.classList.remove('cap-ok','cap-warn','cap-bad');
    if (ratio < 0.8) gaugeText.classList.add('cap-ok');
    else if (ratio <= 1.0) gaugeText.classList.add('cap-warn');
    else gaugeText.classList.add('cap-bad');
  }
  if (gaugeFill) {
    gaugeFill.style.width = `${Math.min(ratio * 100, 100)}%`;
    gaugeFill.classList.remove('warn','bad');
    if (ratio >= 0.8 && ratio <= 1.0) gaugeFill.classList.add('warn');
    else if (ratio > 1.0) gaugeFill.classList.add('bad');
  }

  const on = STATE.muxRunning;
  const startBtn = $('#btnStart');
  if (startBtn) {
    const exceeded = cap.totalCu > cap.maxCu;
    const noneOn = !(STATE.preset.services || []).some((s) => s.enabled !== false);
    startBtn.disabled = on || exceeded || locked_pwd || noneOn;
    if (locked_pwd) startBtn.title = 'Change password first';
    else if (exceeded) startBtn.title = 'CU capacity exceeded';
    else if (noneOn) startBtn.title = 'All services are OFF';
    else startBtn.title = '';
  }
  // Show async errors (e.g. HackRF not connected)
  if (STATE.lastError) {
    showToast(STATE.lastError);
    STATE.lastError = null;
  }

  const isFail = STATE.muxStatus === 'fail';
  const onAir = $('#onAir');
  setText(onAir, isFail ? 'FAIL' : (on ? 'ON AIR' : 'OFF AIR'));
  onAir.classList.toggle('on', on && !isFail);
  onAir.classList.toggle('fail', isFail);

  // Duration counter
  const durEl = $('#onAirDuration');
  if (durEl) {
    durEl.classList.toggle('on', on && !isFail);
    durEl.classList.toggle('fail', isFail);
    durEl.classList.toggle('off', !on && !isFail);
    updateDuration();
  }
  if (!durationTimer) {
    durationTimer = setInterval(updateDuration, 1000);
  }

  renderStats(cap);

  // multiplex order after the restart (= on air when nothing waits); ⇅ marks a service that will move
  const services = viewSort([...STATE.preset.services].sort((a,b) => plannedOrderOf(a) - plannedOrderOf(b)));
  const onAirPos = new Map([...STATE.preset.services].sort((a,b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0)).map((s, i) => [s.id, i + 1]));
  const plannedPos = new Map([...STATE.preset.services].sort((a,b) => plannedOrderOf(a) - plannedOrderOf(b)).map((s, i) => [s.id, i + 1]));
  const viewActive = VIEW.sort !== 'order' || VIEW.q.trim() !== '';
  $('#svcTable')?.classList.toggle('compact', VIEW.compact);
  const viewHint = $('#svcViewHint');
  if (viewHint) viewHint.textContent = viewActive ? 'Drag & drop reordering disabled while sorted or filtered' : '';
  if ($('#svcArrowMove')) $('#svcArrowMove').disabled = viewActive;
  // multiplex started / stopped since the last refresh (new order applied): box '↑↓ move' back to unticked
  const muxRun = `${STATE.muxRunning}:${STATE.muxSinceMs || 0}`;
  if (_arrowsMuxRun !== null && _arrowsMuxRun !== muxRun && VIEW.arrows) {
    VIEW.arrows = false; saveView();
    if ($('#svcArrowMove')) $('#svcArrowMove').checked = false;
  }
  _arrowsMuxRun = muxRun;
  // phones (no drag & drop, no arrow keys): ▲ ▼ for the selected row, same rules as the keys
  $('#svcMove')?.classList.toggle('hidden', !selectedServiceId || viewActive || !STATE.preset.services.some((s) => s.id === selectedServiceId));
  if (!services.length) {
    svcTableBody.innerHTML = `<tr><td class="muted" colspan="20">No service found.</td></tr>`;
    updateActBar();   // no row: no bar
    return;
  }

  // Index existing rows by service ID for reuse (prevents image flicker)
  const oldRows = new Map();
  for (const r of [...svcTableBody.querySelectorAll('tr[data-service-id]')]) {
    oldRows.set(r.dataset.serviceId, r);
  }

  const orderedRows = [];
  for (const svc of services) {
    let tr = oldRows.get(svc.id);
    const isNew = !tr;
    if (isNew) {
      tr = document.createElement('tr');
      tr.dataset.serviceId = svc.id;
    }
    oldRows.delete(svc.id);

    tr.dataset.order = svc.ui?.order ?? 0;
    tr.draggable = !viewActive;   // ON AIR too: the new order waits for the multiplex restart
    tr.style.cursor = tr.draggable ? 'grab' : 'default';
    tr.style.display = viewMatch(svc) ? '' : 'none';
    tr.classList.toggle('selected', selectedServiceId === svc.id);
    tr.classList.toggle('svc-off', svc.enabled === false);

    const status = svc.runtime?.status || 'UNKNOWN';
    const dlsPreview = svc.runtime?.currentDls || (svc.metadata?.defaultDlsAllowed !== false ? (svc.metadata?.defaultDls || '') : '');
    // ON AIR: thumbnails show what odr-padenc really sends (runtime.airSlides: the cover alone, or a
    // logo during its turn, or the logos), not every image of slide/
    const airFiles = STATE.muxRunning && Array.isArray(svc.runtime?.airSlides) && svc.runtime.airSlides.length ? svc.runtime.airSlides : null;
    const trackKey = `${dlsPreview || ''}${airFiles ? `|${airFiles.map((f) => f + (svc.runtime.airSlideVersions?.[f] || '')).join(',')}` : ''}`;
    const svcKey = encodeURIComponent(svc.pad?.fifoName || svc.id);
    const backupUri = svc.input?.backupUri || '';
    const isDirectInput = ['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase());
    const activeUri = svc.runtime?.activeUri || '';
    const isHealthy = status === 'RUNNING';
    const isWarning = status === 'WARNING';
    const isActive = isHealthy || isWarning;
    // green only once audio reaches the mux: a dead stream keeps the encoder RUNNING ~20 s before it stops
    const muxIn = STATE.muxRunning ? MUX_STATS?.inputs?.[svc.id] : null;
    const noMuxData = muxIn?.state === 'NoData';
    // ...and orange while the input glitches (underruns rising in the last 30 s, start-up excluded): gaps on air
    const muxGlitch = Boolean(muxIn?.recentGlitch && !muxIn.starting);
    const dotWarn = noMuxData || muxGlitch;
    const dotTitle = noMuxData ? 'Encoder started, no audio reaches the mux yet'
      : muxGlitch ? 'Underruns in the last 30 s: audio gaps on air' : undefined;
    const activeIsMain = isActive && Boolean(activeUri && svc.input?.uri && activeUri === svc.input.uri);
    const activeIsBackup = isActive && !activeIsMain && Boolean(activeUri && backupUri && activeUri === backupUri);
    // Backup not in use: red when the watchdog's check (every 5 s while the encoder runs) has not reached
    // it for 30 s — else grey (standby). Not judged in the first 30 s after Start or while the encoder is down.
    // A backup identical to the main stream is never checked by the watchdog (nothing to switch to): grey, never red.
    const backupDown = isActive && !activeIsBackup && Boolean(backupUri) && backupUri !== svc.input?.uri && Date.now() - (STATE.muxSinceMs || 0) > 30000
      && Date.now() - (svc.runtime?.lastOkBackupMs || 0) > 30000;

    const ps8 = svc.identity.ps8 || '';
    const ps16 = svc.identity.ps16 || '';
    const hasMismatch = shortLabelMismatch(ps8, ps16);
    const ps8Title = hasMismatch
      ? `Short label "${ps8}" is not subset of label "${ps16}"`
      : '';

    // Cell definitions: [cssClass, innerHTML]
    const cells = [
      ['', badge(status) + (STATE.muxRunning ? bufTag(MUX_STATS?.inputs?.[svc.id]) + pendingTag(svc.runtime) : '')
        // why the encoder keeps stopping (last error line of odr-audioenc), while it restarts in a loop
        + (STATE.muxRunning && (status === 'ERROR' || status === 'WARNING') && svc.runtime?.encLastError
          ? `<div class="muted hide-mobile enc-err" style="font-size:11px;max-width:220px;color:var(--red);" title="${esc(svc.runtime.encLastError)}">${esc(svc.runtime.encLastError.length > 70 ? `${svc.runtime.encLastError.slice(0, 70)}…` : svc.runtime.encLastError)}</div>` : '')
        // anti-dropout buffer level (input.dropoutBufferSec): orange when low, empty or the stream is down
        + (STATE.muxRunning && svc.runtime?.dropout
          ? `<div class="muted hide-mobile" style="font-size:11px;${dropoutWarn(svc.runtime.dropout) ? 'color:#f59e0b;' : ''}" title="Anti-dropout buffer: ${esc(dropoutText(svc.runtime.dropout))}">buffer ${svc.runtime.dropout.state === 'dry' ? 'empty' : `${svc.runtime.dropout.levelSec} s`}</div>` : '')],
      ['', `<div class="ps"${ps8Title ? ` title="${esc(ps8Title)}"` : ''}>${esc(ps8)}${urBadge(svc)}${STATE.muxRunning && pendingMuxOf(svc.id)?.['ui.order'] !== undefined && onAirPos.get(svc.id) !== plannedPos.get(svc.id)
        ? `<span class="order-pending" title="Position on air now: ${onAirPos.get(svc.id)} — after the multiplex restart: ${plannedPos.get(svc.id)}">⇅ ${onAirPos.get(svc.id)}→${plannedPos.get(svc.id)}</span>` : ''}</div><div class="muted">${esc(ps16)}</div>`],
      ['col-pid hide-mobile', esc(svc.id)],
      ['col-pty hide-mobile', ptyCell(svc.identity?.pty)],
      ['col-lang hide-mobile', langCell(svc.identity?.languageHex)],
      ['col-bitrate', `${svc.dab.bitrateKbps} kbps`],
      ['col-cu', `${svc.cu ?? ''}`],
      ['col-prot', esc(String(svc.dab.protectionLevel ?? 3))],
      ['col-codec', ((c) => c ? `<span title="${esc(c)}">${esc(c.replace(/\s*\((SBR|PS)\)$/, ''))}</span>`   // short label, full name on hover
        : '<span title="Set by the external encoder">external</span>')(audioOf(svc)?.codec)],
      ['col-ch', ((a) => !a ? '—' : a.channels === 1 ? 'Mono' : 'Stereo')(audioOf(svc))],
      ['col-sr', ((a) => a ? `${esc(String(a.sampleRateHz / 1000))} kHz` : '—')(audioOf(svc))],
      // PAD size (odr-padenc -p); ZMQ/EDI direct: set by the external encoder
      ['col-pad', isDirectInput ? '<span class="muted" title="Set by the external encoder">—</span>'
        : (svc.dab?.padSize ?? 58) === 0 ? '<span title="PAD off: no DLS, no slides">off</span>'
        : ((w) => w ? `<span class="pad-warn" title="${esc(w)}">${esc(String(svc.dab?.padSize ?? 58))}</span>` : esc(String(svc.dab?.padSize ?? 58)))(padRowWarning(svc))],
      ['col-port', `${svc.network.ediOutputTcp.port}`],
      // ZMQ/EDI direct (external encoder): no main/backup stream, even if old URLs are still stored
      ['col-main', streamDot(activeIsMain, !isDirectInput && Boolean(svc.input?.uri), on && svc.enabled !== false, (isWarning || dotWarn) && activeIsMain, isWarning ? undefined : dotTitle)],
      ['col-bkp', streamDot(activeIsBackup, !isDirectInput && Boolean(backupUri), backupDown, (isWarning || dotWarn) && activeIsBackup, isWarning ? undefined : dotTitle)],
      ['col-level', vuMeter(!STATE.muxRunning ? null
        : ['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase()) ? muxPeakLevels(MUX_STATS?.inputs?.[svc.id])
        : fastLevelOf(svc), svc.id)],
      // ZMQ/EDI direct: DLS / DL+ travel in the external encoder's PAD — DABcast's own DLS is not broadcast;
      // the text shown is the one decoded from the multiplex output (/api/direct/meta)
      ['muted col-dls', (isDirectInput
        ? (directMeta(svc)?.dls != null
          ? `<div class="dls-text" title="${esc(`${directMeta(svc).dls} — read from the multiplex (sent by the external encoder)`)}">${esc(directMeta(svc).dls)}</div>`
          : '<div class="dls-text" title="DLS and DL+ are sent by the external encoder (PAD of the ZMQ/EDI input); none read from the multiplex yet">from encoder</div>')
        : `<div class="dls-text" title="${esc(dlsPreview)}">${esc(dlsPreview)}</div>`)
        + dlsMark(svc.enabled === false ? '' : isDirectInput ? directMeta(svc)?.dls : dlsPreview,   // OFF: nothing is sent
          isDirectInput ? false : !svc.runtime?.currentDls || svc.runtime.currentDls === svc.metadata?.defaultDls,
          isDirectInput ? Boolean(directMeta(svc)?.artist || directMeta(svc)?.title) : Boolean(svc.runtime?.dlplusActive))],
      ['col-dlplus', (isDirectInput ? (directMeta(svc)?.artist || directMeta(svc)?.title) : svc.runtime?.dlplusActive) ? '<span class="dlplus-icon" title="DL+ active">DL+</span>' : ''],
      ['muted sls-cell', ''],  // placeholder — image handled separately
      ['row-actions col-actions', `${toggleButtonHtml(svc)}<button class="btn btn-mini" data-act="edit" data-id="${svc.id}">Edit</button><button class="btn btn-mini" data-act="del" data-id="${svc.id}">Del</button>`],
    ];

    const SLS_COL = cells.findIndex(([cls]) => cls.includes('sls-cell'));   // index of the SLS cell (moves when a column is added)

    if (isNew) {
      tr.innerHTML = cells.map(([cls, html]) => `<td${cls ? ` class="${cls}"` : ''}>${html}</td>`).join('');
      // Create persistent img element for SLS thumbnail
      const td = tr.children[SLS_COL];
      const img = document.createElement('img');
      img.className = 'sls-thumb';
      img.draggable = false;
      img.style.display = 'none';
      img.onerror = function() { this.style.display = 'none'; };
      td.appendChild(img);
      td._svcKey = svcKey;
      td._trackKey = trackKey;
    } else {
      // Update only changed cells (prevents image flicker)
      const tds = tr.children;
      for (let i = 0; i < cells.length && i < tds.length; i++) {
        if (i === SLS_COL) continue; // skip — handled below
        const html = cells[i][1];
        if (tds[i]._last !== html) {
          tds[i].innerHTML = html;
          tds[i]._last = html;
        }
      }
      const td = tds[SLS_COL];
      td._svcKey = svcKey;
      td._trackKey = trackKey;
    }
    // Slideshow disabled: thumbnail greyed (the logo stays in slide/ but is not sent)
    const slsOff = svc.pad?.sls?.enabled === false;
    const slsTd = tr.children[SLS_COL];
    slsTd.title = slsOff ? 'Slideshow disabled (DLS only): no image is sent' : '';
    const slsImg = slsTd.querySelector('img.sls-thumb');
    if (slsImg) slsImg.style.opacity = slsOff ? '0.25' : '';

    // ZMQ/EDI direct input: the last slide decoded from the multiplex (/api/direct/slide) replaces
    // the local slide rotation (DABcast's own slides are not sent for these services)
    const dSlide = isDirectInput ? directMeta(svc)?.slide : null;
    if (dSlide && slsImg) {
      slideRotation.delete(svc.id);
      const url = `/api/direct/slide?id=${encodeURIComponent(svc.id)}&v=${dSlide.at}`;
      if (slsImg.getAttribute('src') !== url) { slsImg.src = url; slsImg.style.display = ''; }
      slsTd.title = 'Slide read from the multiplex (sent by the external encoder)';
    } else {
      // Refresh slide list when track changes
      _refreshSlideList(svc.id, svcKey, trackKey, false, airFiles);
    }

    orderedRows.push(tr);
  }
  // SPI data service (page SPI/EPG) shown as one grey row after the stations: display only
  const spiTr = spiTableRow();
  if (spiTr) orderedRows.push(spiTr);

  // Remove deleted service rows
  for (const stale of oldRows.values()) stale.remove();

  // Ensure correct DOM order
  for (let i = 0; i < orderedRows.length; i++) {
    if (svcTableBody.children[i] !== orderedRows[i]) {
      svcTableBody.insertBefore(orderedRows[i], svcTableBody.children[i] || null);
    }
  }
  // Remove extra children (e.g. stale "no services" placeholder)
  while (svcTableBody.children.length > orderedRows.length) {
    svcTableBody.lastChild.remove();
  }

  // ON AIR: only OFF services (not in the running mux) can be deleted
  document.querySelectorAll('[data-act="del"]').forEach((b) => {
    const s = STATE.preset.services.find((x) => x.id === b.dataset.id);
    b.disabled = STATE.muxRunning && s?.enabled !== false;
    b.title = b.disabled ? 'ON AIR: turn the service OFF first, then delete it' : 'Delete this service';
  });

  // Setup drag & drop for service reordering
  setupDragAndDrop();
  updateActBar();
}

// Phones: the bar shows the ON / Edit / Del buttons of the selected row; they press the row's own
// buttons (same confirmations and ON AIR rules), their label / disabled / title are copied from them
function updateActBar() {
  const bar = $('#svcActBar');
  if (!bar) return;
  const row = selectedServiceId ? svcTableBody.querySelector(`tr[data-service-id="${CSS.escape(selectedServiceId)}"]`) : null;
  const svc = row && STATE?.preset?.services.find((s) => s.id === selectedServiceId);
  bar.classList.toggle('hidden', !svc);
  document.body.classList.toggle('has-actbar', Boolean(svc));
  if (!svc) return;
  $('#svcActName').textContent = svc.identity?.ps8 || svc.id;
  // ▶ listens to this station in the mini player (ON AIR, service ON); ■ when it is the one playing
  const play = bar.querySelector('[data-bar-play]');
  if (play) {
    const can = Boolean(STATE?.muxRunning) && svc.enabled !== false;
    const here = PL.playing && PL.svcId === svc.id;
    play.classList.toggle('hidden', !can && !here);
    play.textContent = here ? '■' : '▶';
    play.title = here ? 'Stop the player' : 'Listen to this station (mini player)';
    play.setAttribute('aria-label', play.title);
    play.classList.toggle('playing', here);
  }
  for (const b of bar.querySelectorAll('[data-bar-act]')) {
    const src = row.querySelector(`[data-act="${b.dataset.barAct}"]`);
    b.disabled = !src || src.disabled;
    b.title = src?.title || '';
    if (b.dataset.barAct === 'toggle' && src) {
      b.textContent = src.textContent;
      b.classList.toggle('on', src.classList.contains('on'));
      b.classList.toggle('off', src.classList.contains('off'));
      b.classList.toggle('pending', src.classList.contains('pending'));
    }
  }
}
// "?" of the bar: everything the phone table hides, for the selected service (read-only, built at opening)
function svcInfoHtml(svc) {
  const rt = svc.runtime || {};
  const opt = (sel, v) => document.querySelector(`${sel} option[value="${CSS.escape(String(v))}"]`)?.textContent || String(v ?? '—');
  const direct = ['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase());
  const active = rt.activeUri ? (rt.activeUri === svc.input?.uri ? 'Main stream' : rt.activeUri === svc.input?.backupUri ? 'Backup stream' : rt.activeUri) : '—';
  const dls = direct ? directMeta(svc)?.dls : rt.currentDls;
  const tags = direct ? directMeta(svc) : dlplusParts(rt, rt.currentDls || '');
  const sections = [
    ['Identity', [['PS8', svc.identity?.ps8], ['PS16', svc.identity?.ps16], ['PI', `0x${svc.id}`], ['PTY', opt('#f_pty', svc.identity?.pty ?? 10)], ['Language', opt('#f_lang', svc.identity?.languageHex || '0x0F')]]],
    ['Encoding', [['Bitrate', `${svc.dab?.bitrateKbps} kbps`], ['Codec', audioOf(svc)?.codec || 'Set by the external encoder'], ['Protection', `EEP-${svc.dab?.protectionLevel ?? 3}${svc.dab?.eepMode || 'A'}`],
      ['Channels', !audioOf(svc) ? '—' : audioOf(svc).channels === 1 ? 'Mono' : 'Stereo'], ['Sample rate', audioOf(svc) ? `${audioOf(svc).sampleRateHz / 1000} kHz` : '—'], ['CU', svc.cu ?? '—'], ['Input port', svc.network?.ediOutputTcp?.port]]],
    ['Source', direct ? [['Input', `${svc.input.mode} (external encoder)`]]
      : [['Input', svc.input?.mode || '—'], ['Main stream', svc.input?.uri || '—'], ['Backup stream', svc.input?.backupUri || '—'], ['On air from', STATE.muxRunning && svc.enabled !== false && ['RUNNING', 'WARNING'].includes(rt.status) ? active : '—']]],
    ['Now', [['Status', svc.enabled === false ? 'OFF (not in the multiplex)' : (rt.status || '—')], ['DLS', dls || '—'],
      ...(tags?.artist || tags?.title ? [['DL+', `${tags.artist || '—'} / ${tags.title || '—'}`]] : []), ...(rt.encLastError ? [['Last error', rt.encLastError]] : []),
      ...(STATE.muxRunning && rt.dropout ? [['Anti-dropout buffer', dropoutText(rt.dropout)]] : [])]],
  ];
  return sections.map(([h, rows]) => `<div class="svcinfo-sec">${esc(h)}</div><dl class="svcinfo">${
    rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd${/^[a-z]+:\/\//i.test(String(v)) ? ' class="svcinfo-url" title="Tap: whole address"' : ''}>${esc(String(v ?? '—'))}</dd>`).join('')}</dl>`).join('');
}
function showSvcInfo(svc) {
  $('#svcInfoTitle').textContent = svc.identity?.ps8 || svc.id;
  $('#svcInfoSub').textContent = svc.identity?.ps16 || '';
  $('#svcInfoBody').innerHTML = svcInfoHtml(svc);
  $('#dlgSvcInfo').showModal();
}
$('#svcInfoBody')?.addEventListener('click', (e) => e.target.closest('.svcinfo-url')?.classList.toggle('open'));   // long stream address: 2 lines / all
$('#svcActBar')?.addEventListener('click', (e) => {
  if (e.target.closest('[data-bar-play]')) {
    if (!selectedServiceId) return;
    if (PL.playing && PL.svcId === selectedServiceId) plStop(); else { plPlay(selectedServiceId); renderMiniPlayer(); }
    return;
  }
  if (e.target.closest('[data-bar-info]')) {
    const svc = selectedServiceId && STATE?.preset?.services.find((s) => s.id === selectedServiceId);
    if (svc) showSvcInfo(svc);
    return;
  }
  const b = e.target.closest('[data-bar-act]');
  const row = b && selectedServiceId && svcTableBody.querySelector(`tr[data-service-id="${CSS.escape(selectedServiceId)}"]`);
  row?.querySelector(`[data-act="${b.dataset.barAct}"]`)?.click();
});

// --- Slide preview popup ---
let slidePreviewSvcId = null;

svcTableBody.addEventListener('click', (e) => {
  const img = e.target.closest('.sls-thumb');
  if (!img) return;
  const tr = img.closest('tr[data-service-id]');
  if (!tr) return;
  const svcId = tr.dataset.serviceId;
  const rot = slideRotation.get(svcId);
  const dsvc = STATE?.preset?.services?.find((x) => x.id === svcId);
  const decoded = !!(dsvc && plDirect(dsvc) && directMeta(dsvc)?.slide);   // slide read from the mux (no rotation)
  if (!decoded && (!rot || !rot.files.length)) return;
  slidePreviewSvcId = svcId;
  const dlg = $('#dlgSlidePreview');
  const previewImg = $('#slidePreviewImg');
  previewImg.src = img.src;
  dlg.showModal();
  dlg.addEventListener('close', () => { slidePreviewSvcId = null; }, { once: true });
});

// Click on backdrop closes preview
$('#dlgSlidePreview')?.addEventListener('click', function(e) {
  if (e.target === this) this.close();
});

// --- Slide rotation for thumbnails ---

/** Fetch slide list for a service and update rotation state */
async function _refreshSlideList(svcId, svcKey, trackKey, force = false, airFiles = null) {
  let rot = slideRotation.get(svcId);
  if (!force && rot && rot.key === trackKey) return; // already up-to-date
  try {
    let files = airFiles ? [...airFiles] : await api(`/api/mot/${svcKey}/slides`);
    // ON AIR the list is already known: let render() put a new row in the page first, else _showSlide() did not
    // find it and the thumbnail only came with the next 5 s rotation (at each page load)
    if (airFiles) await null;
    if (!Array.isArray(files)) return;
    // Not on air (mux stopped or service OFF): logos only — the last track cover stays in slide/
    // after a stop but is not sent any more
    if (!airFiles && files.some((f) => f !== 'cover.jpg')) files = files.filter((f) => f !== 'cover.jpg');
    // Preserve current index if forcing refresh (logo added/deleted)
    const currentIndex = force && rot ? rot.index : 0;
    slideRotation.set(svcId, { files, index: currentIndex, key: trackKey, svcKey });
    // Show first slide immediately
    _showSlide(svcId);
  } catch { /* ignore */ }
}

/** Force refresh slide list for a service (e.g., after uploading/deleting logo) */
async function _forceRefreshSlides(svcId) {
  const svc = STATE?.preset?.services?.find(s => s.id === svcId);
  if (!svc) return;
  const svcKey = encodeURIComponent(svc.pad?.fifoName || svc.id);
  const dlsPreview = svc.runtime?.currentDls || (svc.metadata?.defaultDlsAllowed !== false ? (svc.metadata?.defaultDls || '') : '');
  const airFiles = STATE.muxRunning && Array.isArray(svc.runtime?.airSlides) && svc.runtime.airSlides.length ? svc.runtime.airSlides : null;
  const trackKey = `${dlsPreview || ''}${airFiles ? `|${airFiles.map((f) => f + (svc.runtime.airSlideVersions?.[f] || '')).join(',')}` : ''}`;
  await _refreshSlideList(svcId, svcKey, trackKey, true, airFiles);
}

/** Preload and display current slide for a service */
function _showSlide(svcId) {
  const rot = slideRotation.get(svcId);
  if (!rot) return;
  const dsvc = STATE?.preset?.services?.find((x) => x.id === svcId);
  if (dsvc && plDirect(dsvc) && directMeta(dsvc)?.slide) { slideRotation.delete(svcId); return; }   // decoded slide shown instead
  const tr = svcTableBody.querySelector(`tr[data-service-id="${svcId}"]`);
  if (!tr) return;
  const td = tr.querySelector('td.sls-cell');   // SLS column (found by class: its index moves when a column is added)
  const img = td?.querySelector('img');
  if (!img) return;
  if (!rot.files.length) {   // last picture removed: the thumbnail goes too (it stayed shown before)
    img.removeAttribute('src');
    img.style.display = 'none';
    return;
  }
  const file = rot.files[rot.index % rot.files.length];
  // ON AIR: address with the version of the picture (new cover = new version), kept by the browser and not asked
  // for again while it is the same. Version unknown: timestamp, as before.
  const ver = STATE?.muxRunning && dsvc?.runtime?.airSlideVersions?.[file];
  const url = `/api/mot/${rot.svcKey}/slide/${encodeURIComponent(file)}?${ver ? `ver=${encodeURIComponent(ver)}` : `v=${encodeURIComponent(rot.key)}&t=${Date.now()}`}`;
  if (ver && img.getAttribute('src') === url && img.style.display !== 'none') return;
  const tmp = new Image();
  tmp.onload = () => {
    img.src = url; img.style.display = '';
    // Also update preview popup if open for this service
    if (slidePreviewSvcId === svcId) {
      const previewImg = $('#slidePreviewImg');
      if (previewImg) previewImg.src = url;
    }
  };
  tmp.onerror = () => {
    img.style.display = 'none';
    // Remove failed file from rotation so we don't keep trying to load it
    rot.files = rot.files.filter(f => f !== file);
    if (rot.files.length && rot.index >= rot.files.length) rot.index = 0;
    // a cover replaced on the server between two refreshes (new song: cover.jpg removed, then the new one
    // written) also fails here: list read again at the next refresh, else the thumbnail stayed hidden
    // ('no slide' in the Slides window) until the title or the slides on air changed
    rot.key = '';
  };
  tmp.src = url;
}

// Rotate all thumbnails every 5 seconds
setInterval(() => {
  for (const [svcId, rot] of slideRotation) {
    if (rot.files.length > 1) {
      // Multiple slides: rotate to next
      rot.index = (rot.index + 1) % rot.files.length;
    }
    // Always refresh display (even single slide) to catch cover updates
    _showSlide(svcId);
  }
}, 5000);

// Phones: the DLS and DL+ columns become one mark (green ✓ = DLS sent, grey ✓ = default text,
// — = none, DL+ badge = DLS with DL+ tags); a tap shows the whole text (showDlsBubble)
function dlsMark(text, isDefault, dlplus) {
  const t = String(text || '').trim();
  const cls = !t ? 'none' : (isDefault && !dlplus ? 'def' : 'ok');
  const inner = !t ? '—' : (dlplus ? '<span class="dlplus-icon">DL+</span>' : '✓');
  return `<button type="button" class="dls-mark ${cls}" data-dls="${esc(t)}" aria-label="DLS: ${esc(t || 'none')}">${inner}</button>`;
}
function showDlsBubble(mark) {
  let b = document.getElementById('dlsBubble');
  if (!b) { b = document.createElement('div'); b.id = 'dlsBubble'; b.className = 'dls-bubble'; document.body.appendChild(b); }
  const svcId = mark.closest('tr[data-service-id]')?.dataset.serviceId || '';
  if (!b.hidden && b.dataset.svc === svcId) { b.hidden = true; return; }   // same mark again: close (the mark itself is redrawn by refresh)
  b.dataset.svc = svcId;
  b.textContent = mark.dataset.dls || 'No DLS';
  b.hidden = false;
  const r = mark.getBoundingClientRect();
  const w = Math.min(280, window.innerWidth - 16);
  b.style.width = `${w}px`;
  b.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8)) + window.scrollX}px`;
  b.style.top = `${r.bottom + 6 + window.scrollY}px`;
}
document.addEventListener('click', (e) => {   // a tap anywhere else (bubble included) closes it
  const b = document.getElementById('dlsBubble');
  if (b && !b.hidden && !e.target.closest('.dls-mark')) b.hidden = true;   // the bubble itself too
});

// SPI data service row (logos / programme guide): shown while it is in the multiplex (capacity.dataCu > 0),
// not draggable, not selectable; bitrate / protection read once from /api/spi when the CU change
let _spiTr = null, _spiInfo = null, _spiInfoCu = null;
function spiTableRow() {
  const cu = STATE?.preset?.capacity?.dataCu || 0;
  if (!cu || VIEW.q.trim()) return null;
  if (_spiInfoCu !== cu) {
    _spiInfoCu = cu;
    api('/api/spi').then((r) => { _spiInfo = r.settings; render(); }).catch(() => {});
  }
  const e = STATE.settings?.ensemble || {};
  const hex = (v, n, d) => String(v || d).replace(/^0x/i, '').padStart(n, '0').slice(-n).toUpperCase();
  const sid = `${hex(e.eccHex, 2, 'E1')}${hex(e.idHex, 4, '0')}F1`;
  const dash = '<span class="muted">—</span>';
  const cells = [
    ['', '<span class="pill spi-pill" title="Data service: station logos and programme guide (SPI)">DATA</span>'],
    ['', `<div class="ps">SPI <span class="muted show-mobile spi-mob">logos · guide</span></div><div class="muted">${esc(`${e.shortlabel || 'DAB'} SPI`.slice(0, 16))}</div>`],
    ['col-pid hide-mobile', `<span title="Data service SId">${sid}</span>`],
    ['col-pty hide-mobile', dash], ['col-lang hide-mobile', dash],
    ['col-bitrate', _spiInfo ? `${_spiInfo.bitrate} kbps` : dash],
    ['col-cu', String(cu)],
    ['col-prot', _spiInfo ? esc(String(_spiInfo.protection)) : dash],
    ['col-codec', '<span title="Packet mode, MOT (SPI user application)">Data</span>'],
    ['col-ch', dash], ['col-sr', dash], ['col-pad', dash], ['col-port', dash], ['col-main', ''], ['col-bkp', ''], ['', ''],
    ['muted col-dls', '<span class="spi-dls hide-mobile">Logos · programme guide</span>'], ['col-dlplus', ''], ['muted sls-cell', ''],
    ['row-actions col-actions', '<button class="btn btn-mini" data-act="spi" title="Open the SPI / EPG page">SPI/EPG…</button>'],
  ];
  const html = cells.map(([cls, h]) => `<td${cls ? ` class="${cls}"` : ''}>${h}</td>`).join('');
  if (!_spiTr) { _spiTr = document.createElement('tr'); _spiTr.className = 'spi-row'; }
  if (_spiTr._last !== html) { _spiTr.innerHTML = html; _spiTr._last = html; }
  return _spiTr;
}

// Drag & drop for service reordering
function setupDragAndDrop() {
  const rows = svcTableBody.querySelectorAll('tr[draggable="true"]');

  rows.forEach(row => {
    if (row.dataset.dragSetup === 'true') return;
    row.dataset.dragSetup = 'true';

    row.addEventListener('dragstart', (e) => {
      draggedRow = row;
      row.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });

    row.addEventListener('dragend', async () => {
      const moved = draggedRow;
      draggedRow = null;
      if (moved) moved.style.opacity = '';

      // Persist order from current DOM
      const current = Array.from(svcTableBody.querySelectorAll('tr[data-service-id]'));
      const newOrder = current.map(r => r.dataset.serviceId);
      try {
        await api('/api/services/reorder', {
          method: 'POST',
          body: JSON.stringify({ order: newOrder })
        });
        if (STATE?.muxRunning) showToast('New order saved — applied at the next multiplex restart', 'success');
      } catch (err) { showToast(err.message || String(err)); }
      await refresh();
    });

    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!draggedRow || draggedRow === row) return;
      // Guard: don't insert a detached node (periodic refresh rebuilt DOM)
      if (draggedRow.parentNode !== row.parentNode) return;

      const rect = row.getBoundingClientRect();
      const midpoint = rect.top + rect.height / 2;

      if (e.clientY < midpoint) {
        row.parentNode.insertBefore(draggedRow, row);
      } else {
        row.parentNode.insertBefore(draggedRow, row.nextSibling);
      }
    });

    row.addEventListener('drop', (e) => { e.preventDefault(); });
  });
}

function fillBitrates(selectEl, allowed, value) {
  selectEl.innerHTML = '';
  for (const br of allowed) {
    const opt = document.createElement('option');
    opt.value = String(br);
    opt.textContent = String(br);
    if (br === value) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

// --- Service linking tab (svc.linking: FIG 0/6 + 0/21 + 0/24, checked again by the server) ---
const hex4ui = (v) => String(v || '').replace(/^0x/i, '').toUpperCase();
function linkSummary(l) {
  if (!l?.enabled) return 'off';
  const parts = [...(l.fm || []).map((f) => `FM ${hex4ui(f.pi)}${(f.freqs || []).length ? ` ${[].concat(f.freqs).join(' ')}` : ''}`),
    ...(l.dab || []).map((d) => `DAB ${hex4ui(d.sid)} on ${hex4ui(d.eid)}${d.channel ? ` (${d.channel})` : ''}`)];
  return `${l.hard ? 'hard' : 'soft'} · ${parts.join(' · ') || 'no link'}`;
}
function linkRowHtml(kind, v = {}) {
  const ch = Object.keys(DAB_FREQ_TABLE).map((c) => `<option value="${c}"${c === v.channel ? ' selected' : ''}>${c}</option>`).join('');
  return kind === 'fm'
    ? `<div class="link-row" data-kind="fm"><input class="lk-pi" maxlength="6" placeholder="PI e.g. F201" value="${esc(hex4ui(v.pi))}" />
       <input class="lk-freqs" placeholder="98.5 101.2" value="${esc([].concat(v.freqs || []).join(' '))}" />
       <button type="button" class="icon lk-del" aria-label="Remove">✕</button></div>`
    : `<div class="link-row" data-kind="dab"><input class="lk-sid" maxlength="6" placeholder="SId e.g. F201" value="${esc(hex4ui(v.sid))}" />
       <input class="lk-eid" maxlength="6" placeholder="EId e.g. F001" value="${esc(hex4ui(v.eid))}" />
       <select class="lk-ch"><option value="">channel —</option>${ch}</select>
       <button type="button" class="icon lk-del" aria-label="Remove">✕</button></div>`;
}
// lowest LSN not used by another service (first guess: the 12 low bits of the PI, as a stable default)
function suggestLsn(svc) {
  const used = new Set((STATE?.preset?.services || []).filter((x) => x.id !== svc?.id && x.linking?.enabled).map((x) => Number(x.linking.lsn)));
  let n = (parseInt(hex4ui(svc?.identity?.pi || $('#f_pi')?.value), 16) & 0xFFF) || 1;
  while (used.has(n)) n = n >= 4095 ? 1 : n + 1;
  return n;
}
function fillLinking(svc) {
  const l = svc?.linking || null;
  $('#f_link_on').checked = Boolean(l?.enabled);
  $('#f_link_hard').value = l?.hard ? 'hard' : 'soft';
  $('#f_link_lsn').value = l?.lsn || '';
  $('#linkFmRows').innerHTML = (l?.fm || []).map((f) => linkRowHtml('fm', f)).join('');
  $('#linkDabRows').innerHTML = (l?.dab || []).map((d) => linkRowHtml('dab', d)).join('');
  syncLinking(false);
}
function readLinking() {
  const fm = [...document.querySelectorAll('#linkFmRows .link-row')].map((r) => ({ pi: r.querySelector('.lk-pi').value.trim(), freqs: r.querySelector('.lk-freqs').value.trim() }))
    .filter((f) => f.pi || f.freqs);
  const dab = [...document.querySelectorAll('#linkDabRows .link-row')].map((r) => ({ sid: r.querySelector('.lk-sid').value.trim(), eid: r.querySelector('.lk-eid').value.trim(), channel: r.querySelector('.lk-ch').value }))
    .filter((d) => d.sid || d.eid);
  const enabled = $('#f_link_on').checked;
  if (!enabled && !fm.length && !dab.length) return null;
  const lsn = Number($('#f_link_lsn').value);
  return { enabled, hard: $('#f_link_hard').value === 'hard', lsn: Number.isInteger(lsn) && lsn > 0 ? lsn : null, fm, dab };
}
// hidden JSON field: compared by the restart question / orange 'waiting' display like the other .mux fields
function syncLinking(user = true) {
  const l = readLinking();
  if (user && l?.enabled && !l.lsn) { $('#f_link_lsn').value = suggestLsn(STATE?.preset?.services?.find((x) => x.id === editingId)); return syncLinking(user); }
  $('#f_linking_json').value = l ? JSON.stringify(l) : '';
  const name = $('#f_ps8')?.value.trim() || 'this service';
  const fm = (l?.fm || []).filter((f) => f.pi), dab = (l?.dab || []).filter((d) => d.sid && d.eid);
  $('#linkPreview').innerHTML = !l?.enabled
    ? '<span class="muted">Nothing sent.</span>'
    : `Receivers may switch from <b>${esc(name)}</b> to: ${[...fm.map((f) => `FM station PI <b>${esc(hex4ui(f.pi))}</b>${f.freqs ? ` on ${esc(f.freqs)} MHz` : ' (frequencies found by the receiver)'}`),
      ...dab.map((d) => `DAB service <b>${esc(hex4ui(d.sid))}</b> on multiplex <b>${esc(hex4ui(d.eid))}</b>${d.channel ? ` (${esc(d.channel)})` : ''}`)].join(', ') || '<i>add a link</i>'}.`
      + (l.hard ? '<div class="link-warn">⚠ Hard link: only if the programme is exactly the same at all times (no local ads, no regional opt-out) — receivers switch without notice.</div>'
        : '<div class="muted small">Soft link: receivers treat it as a related programme.</div>')
      + '<div class="muted small">A wrong PI or frequency sends car radios to another station: check them. Applied at the next multiplex start.</div>';
  if (user) updateRestartWarn();
}
document.getElementById('linkCard')?.addEventListener('input', () => syncLinking());
document.getElementById('linkCard')?.addEventListener('change', () => syncLinking());
document.getElementById('linkCard')?.addEventListener('click', (e) => {
  if (e.target.closest('.lk-del')) { e.target.closest('.link-row').remove(); syncLinking(); }
});
document.getElementById('btnLinkFmAdd')?.addEventListener('click', () => { $('#linkFmRows').insertAdjacentHTML('beforeend', linkRowHtml('fm')); $('#linkFmRows .link-row:last-child .lk-pi').focus(); });
document.getElementById('btnLinkDabAdd')?.addEventListener('click', () => { $('#linkDabRows').insertAdjacentHTML('beforeend', linkRowHtml('dab')); $('#linkDabRows .link-row:last-child .lk-sid').focus(); });

function openDialogFor(service) {
  service = withPendingMux(service);   // ON AIR: shows the changes waiting for a multiplex restart (orange fields)
  editingId = service?.id || null;
  const locked = STATE.muxRunning;
  showServiceError('');

  // Restart buttons: ON AIR, existing service that is ON (the encoder runs with the saved settings)
  $('#f_restart_btns').style.display = locked && editingId && service?.enabled !== false ? '' : 'none';
  $('#dlgTitle').textContent = editingId ? `Edit: ${service?.identity?.ps8}` : 'Add service';
  $('#dlgLockHint').textContent = !locked ? ''
    : editingId && service?.enabled === false ? 'ON AIR: this service is OFF — changes are saved without restarting the multiplex'
    : editingId ? 'ON AIR: changing identity, bitrate, protection or audio format needs a multiplex restart — now, or later (saved, applied at the next restart) · audio gain restarts only this service’s encoder (2–3 s) · encoder buffer alone applies at the next mux Start'
    : 'ON AIR: the new service is added OFF — press its ON button to put it on air (restarts the multiplex)';
  $('#dlgLockHint').classList.remove('open');   // phones: one line, a tap shows it all

  // --- General tab ---
  $('#f_pi').value = (service?.identity?.pi || '').replace(/^0x/i, '');
  $('#f_ps8').value = service?.identity?.ps8 || '';
  $('#f_ps16').value = service?.identity?.ps16 || '';
  $('#f_pty').value = service?.identity?.pty ?? 10;
  fillLinking(service);

  $('#f_lang').value = service?.identity?.languageHex || '0x0F';

  fillBitrates($('#f_bitrate'), STATE.allowedBitratesKbps || [], service?.dab?.bitrateKbps ?? 88);
  $('#f_prot').value = String(service?.dab?.protectionLevel ?? 3);

  $('#f_sr').value = String(service?.audio?.sampleRateHz ?? 48000);
  $('#f_ch').value = String(service?.audio?.channels ?? 2);
  $('#f_cu').value = String(service?.cu ?? estimateCu($('#f_bitrate').value, $('#f_prot').value, 'A'));

  // new service: 80 / 40 (≈ 1.9 s of reserve: web streams often pause up to 1 s, then catch up); a
  // service without the field (old presets) keeps 40 / 20, the server's and muxBuilder's default
  $('#f_zbuf').value = service ? (service.input?.zmqBuffer ?? 40) : 80;
  $('#f_zpre').value = service ? (service.input?.zmqPrebuffering ?? 20) : 40;

  syncBufSel();

  $('#f_encbuf').value = service?.input?.encoderBufferMs ?? 200;
  if ($('#f_dropbuf')) $('#f_dropbuf').value = service ? (service.input?.dropoutBufferSec || 0) : 15;   // new service: 15 s, saved ones keep theirs (absent = 0 = off)
  if ($('#f_drift')) $('#f_drift').value = service?.input?.driftComp === true ? '1' : '0';
  $('#f_gain').value = service?.audio?.gainDb ?? 0;
  $('#f_codec').value = service?.audio?.codec || 'HE-AAC v1 (SBR)';
  resetInfo($('#dlgService'));   // codec advice opens hidden (ⓘ)
  // New service: 40 bytes (58 took ~13 % of an 88 kbps HE-AAC stream; 40 still sends a 15 kB cover in ~16 s)
  $('#f_padsize').value = service ? (service.dab?.padSize ?? 58) : 40;
  $('#f_slideshow').value = service?.pad?.sls?.enabled === false ? '0' : '1';

  // PS (Parametric Stereo) requires stereo
  const chSel = $('#f_ch');
  if ($('#f_codec').value === 'HE-AAC v2 (PS)') {
    chSel.value = '2';
    chSel.disabled = true;
  } else {
    chSel.disabled = false;
  }

  // --- Audio tab ---
  const _rawMode = (service?.input?.mode || 'GSTREAMER').toUpperCase();
  if (_rawMode === 'ZMQ' || _rawMode === 'EDI' || _rawMode === 'ALSA' || _rawMode === 'AES67') {
    $('#f_src').value = _rawMode;
  } else {
    $('#f_src').value = _rawMode.includes('GST') ? 'GSTREAMER' : 'VLC';
  }
  const _port = service?.network?.ediOutputTcp?.port;
  const _portEl = document.getElementById('f_direct_port');
  if (_portEl) _portEl.value = _port ? String(_port) : '';
  fillBitrates($('#f_direct_bitrate'), STATE.allowedBitratesKbps || [], service?.dab?.bitrateKbps ?? 88);
  const _dprotEl = document.getElementById('f_direct_prot');
  if (_dprotEl) _dprotEl.value = String(service?.dab?.protectionLevel ?? 3);
  if ($('#f_edi_transport')) $('#f_edi_transport').value = service?.input?.ediTransport === 'tcp' ? 'tcp' : 'udp';
  updateSourceVisibility();
  $('#f_uri').value = service?.input?.uri || '';
  // AES67: aes67://address:port?format=&rate=&channels=&iface= → address:port + format row
  const _aes = /^aes67:\/\/([^/?]+)\/?(?:\?(.*))?$/i.exec(_rawMode === 'AES67' ? String(service?.input?.uri || '') : '');
  const _aq = new URLSearchParams(_aes?.[2] || '');
  if (_aes) $('#f_uri').value = _aes[1];
  $('#f_aes67_format').value = (_aq.get('format') || 'L24').toUpperCase() === 'L16' ? 'L16' : 'L24';
  $('#f_aes67_rate').value = ['44100', '96000'].includes(_aq.get('rate')) ? _aq.get('rate') : '48000';
  $('#f_aes67_ch').value = _aq.get('channels') === '1' ? '1' : '2';
  $('#f_aes67_iface').value = _aq.get('iface') || '';
  $('#f_backup').value = service?.input?.backupUri || '';
  $('#f_backup').dataset.had = $('#f_backup').value.trim() ? '1' : '';   // a backup typed into an empty field turns the failover on
  $('#f_backup_mode').value = service?.input?.backupMode || (['ALSA', 'AES67'].includes($('#f_src').value) ? 'GSTREAMER' : '');

  $('#f_thresh').value = service?.watchdog?.silenceThresholdSec ?? 10;
  $('#f_return').value = service?.watchdog?.returnToMainAfterSec ?? 60;
  $('#f_switch').value = service?.watchdog?.switchToBackupOnSilence !== false ? '1' : '0';   // new service: Yes (same default as the server)

  // --- Metadata tab ---
  $('#f_meta_mode').value = service?.metadata?.mode || 'STREAM';
  if (['ALSA', 'AES67'].includes($('#f_src').value) && $('#f_meta_mode').value === 'STREAM') $('#f_meta_mode').value = 'NONE';   // no ICY title on a sound card / AES67
  $('#f_default_dls').value = service?.metadata?.defaultDls || '';
  updateDlsCount();
  $('#f_sls_url').value = service?.metadata?.slsUrl || '';

  // JSON mode fields
  $('#f_json_url').value = service?.metadata?.url || '';
  $('#f_json_interval').value = service?.metadata?.intervalSec ?? 10;
  // keys empty (grey 'e.g.' hint) unless set: empty = default key on the server. Without a JSON URL, a key
  // equal to its default (artist / title / slide, written by older versions) shows the hint too, so a
  // stream service does not look configured for JSON; with a URL the keys in use are shown as they are
  const hasJsonUrl = Boolean(service?.metadata?.url);
  const keyField = (v, def) => (!v || (v === def && !hasJsonUrl) ? '' : v);
  $('#f_json_artist').value = keyField(service?.metadata?.artistKey, 'artist');
  $('#f_json_title').value = keyField(service?.metadata?.titleKey, 'title');
  $('#f_json_sls').value = keyField(service?.metadata?.slsKey, 'slide');
  $('#f_json_dls').value = service?.metadata?.dlsKey || '';   // optional: empty = "Artist - Title"
  $('#f_json_start').value = service?.metadata?.startKey || '';
  $('#f_json_duration').value = service?.metadata?.durationKey || '';
  $('#f_json_trackmax').value = service?.metadata?.trackMaxMin ?? 8;
  $('#f_json_logoevery').value = service?.metadata?.logoEverySec ?? 40;
  $('#f_logo_rotate').value = service ? (service.metadata?.logoRotateSec ?? 0) : 20;   // new service: 20 s; existing without it: 0 (as before)
  $('#f_cover_lookup').value = service?.metadata?.coverLookup === 'web' ? 'web' : '';
  $('#f_dlplus_enabled').value = service?.dlplus?.enabled !== false ? 'yes' : 'no';
  $('#f_json_default_dls').value = service?.metadata?.defaultDlsAllowed !== false ? 'yes' : 'no';
  // manual text not sent = 'None' button (no DLS); saved back as NONE + defaultDlsAllowed false
  if ($('#f_meta_mode').value === 'NONE' && $('#f_json_default_dls').value === 'no') $('#f_meta_mode').value = 'OFF';
  $('#jsonTestStatus').textContent = '';
  $('#jsonTestStatus').className = 'json-status';
  const cpb = $('#coverPreviewBox'); if (cpb) cpb.style.display = 'none';
  const wpb = $('#webCoverPreviewBox'); if (wpb) wpb.style.display = 'none';
  if ($('#webCoverTestStatus')) $('#webCoverTestStatus').textContent = '';
  $('#btnMetaApply')?.classList.toggle('hidden', !editingId);   // new service: saved by OK only
  updateMetaModeVisibility();
  renderMetaLive();
  renderDropoutLive();
  // each opening starts the same way (unfolding / folding stays possible meanwhile): Titles source, Text,
  // Advanced buffers folded; Station logo unfolded on a computer, folded on a phone (same width as the mobile CSS);
  // DAB coding and Failover unfolded for a new service, folded when editing
  const phone = window.matchMedia('(max-width: 820px)').matches;
  try { localStorage.setItem('dabcast.metaFold', JSON.stringify({ ...metaFoldState(), source: true, text: true, advanced: true, logo: phone, coding: Boolean(editingId), failover: Boolean(editingId) })); } catch { /* ignore */ }
  applyMetaFold();
  updatePsCounts();
  updatePadHelp();
  updateLowRateNote();
  updateCuImpact();
  ['f_uri_test', 'f_backup_test'].forEach((id) => { const el = document.getElementById(id); if (el) el.textContent = ''; });

  updateOtherLogos();
  // SLS preview (logo or slsUrl)
  const img = $('#slsImg');
  const slsWrap = $('#slsImgWrap');
  const hint = $('#slsHint');
  if (img) {
    const slsUrlVal = service?.metadata?.slsUrl || '';
    if (slsUrlVal) {
      // SLS URL is set — show it as preview (may be data: or http:)
      img.src = slsUrlVal;
      img.style.display = 'block';
      if (slsWrap) slsWrap.classList.remove('no-logo');
      if (hint) hint.textContent = 'SLS via URL';
      img.onerror = () => {
        img.removeAttribute('src');
        img.style.display = 'none';
        if (slsWrap) slsWrap.classList.add('no-logo');
        if (hint) hint.textContent = 'Invalid SLS URL';
      };
    } else if (editingId) {
      const key = (service?.pad?.fifoName || service?.identity?.ps8 || service?.id || '').toString();
      img.src = `/api/mot/${encodeURIComponent(key)}/logo?ts=${Date.now()}`;
      img.style.display = 'block';
      if (slsWrap) slsWrap.classList.remove('no-logo');
      if (hint) hint.textContent = `Logo: data/mot/${key.toUpperCase()}/slide/logo.*`;
      img.onerror = () => {
        img.removeAttribute('src');
        img.style.display = 'none';
        if (slsWrap) slsWrap.classList.add('no-logo');
        if (hint) hint.textContent = 'No default logo';
      };
    } else {
      img.removeAttribute('src');
      img.style.display = 'none';
      if (slsWrap) slsWrap.classList.add('no-logo');
      if (hint) hint.textContent = '';
    }
  }

  // ON AIR: fields stay editable — edit restarts the mux on save, a new service is added OFF
  MUX_RESTART_FIELDS.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = false;
  });
  syncCodingDirect();
  const waiting = (locked && pendingMuxOf(editingId)) || {};
  document.querySelectorAll('#dlgService .meta-card').forEach((c) => c.classList.remove('has-pending'));
  Object.entries(PENDING_MUX_UI).forEach(([p, [fid]]) => {
    const el = fid && document.getElementById(fid);
    if (!el) return;
    el.classList.toggle('pending-field', p in waiting);
    if (p in waiting) el.closest('.meta-card')?.classList.add('has-pending');   // folded section: seen without opening it
    if (p in waiting) el.title = 'Waiting for a multiplex restart (on air now: ' + String(pathGet(STATE.preset.services.find((x) => x.id === editingId), p) ?? '—') + ')';
    else if (el.title?.startsWith('Waiting for a multiplex restart')) el.removeAttribute('title');
  });
  $('#f_direct_bitrate')?.classList.toggle('pending-field', 'dab.bitrateKbps' in waiting);
  $('#f_direct_prot')?.classList.toggle('pending-field', 'dab.protectionLevel' in waiting);
  $('#f_bufsel')?.classList.toggle('pending-field', 'input.zmqBuffer' in waiting || 'input.zmqPrebuffering' in waiting);
  if (Object.keys(waiting).length) $('#dlgLockHint').textContent += ' · orange fields: saved, waiting for a multiplex restart';
  restartSnapshot = locked && editingId ? restartFieldValues() : null;
  encRestartSnapshot = locked && editingId ? encRestartFieldValues() : null;
  updateRestartWarn();

  // reset tabs
  setActiveTab('general');

  dlg.showModal();
  renderMetaLive();   // only drawn once the window is open: it showed the previous service until the next refresh
  equalizeSvcTabs();
  svcSnapshot = new Map();
  snapshotSvcForm();
}

// Same dialog height on the three tabs (the tallest one); recomputed when a block is (un)folded,
// so folding shrinks the dialog again and unfolding grows it. Capped at what fits the screen: a long
// Metadata tab (blocks unfolded) no longer leaves General / Audio with an empty area and OK off screen.
function equalizeSvcTabs() {
  const panels = [...document.querySelectorAll('#dlgService .tabpanel')];
  const top = $('#dlgService')?.scrollTop || 0;
  panels.forEach((p) => { p.style.minHeight = ''; });
  const dlg = $('#dlgService'), active = panels.find((p) => !p.classList.contains('hidden'));
  // each tab measured alone: two shown together can bring a scroll bar, so other line breaks
  const only = (x) => panels.forEach((p) => p.classList.toggle('hidden', p !== x));
  const tallest = Math.max(...panels.map((p) => { only(p); return p.offsetHeight; }));
  only(active);
  const chrome = dlg && active ? dlg.scrollHeight - active.offsetHeight : 0;   // title, tabs, buttons…
  let fit = tallest;
  if (active) { active.style.minHeight = '9999px'; fit = dlg.offsetHeight - chrome; }   // tallest dialog this screen allows (measured: phones have their own limit)
  panels.forEach((p) => { p.style.minHeight = `${Math.max(0, Math.min(tallest, fit))}px`; });
  if (dlg && dlg.scrollTop !== top) dlg.scrollTop = top;   // measuring must not move what is being read
}
window.addEventListener('resize', () => { if ($('#dlgService')?.open) equalizeSvcTabs(); });   // phone turned
// a tab whose content changes size once open (texts translated just after the opening, a message, a field shown)
if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(() => { if ($('#dlgService')?.open) equalizeSvcTabs(); });
  document.querySelectorAll('#dlgService .tabpanel > *').forEach((n) => ro.observe(n));
}
$('#dlgLockHint')?.addEventListener('click', (e) => { e.currentTarget.classList.toggle('open'); equalizeSvcTabs(); });
// ⓘ of a dialog title: shows / hides the explanation(s) it names (hidden again at each opening)
document.addEventListener('click', (e) => {
  const b = e.target.closest('.info-btn');
  if (!b) return;
  const show = !b.classList.contains('active');
  b.classList.toggle('active', show);
  document.querySelectorAll(b.dataset.infoFor).forEach((t) => t.classList.toggle('open', show));
});
function resetInfo(dlg) {
  dlg.querySelectorAll('.info-btn').forEach((b) => b.classList.remove('active'));
  dlg.querySelectorAll('.info-text').forEach((t) => t.classList.remove('open'));
}

function setActiveTab(tab) {
  activeTab = tab;
  document.querySelectorAll('#dlgService .tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  document.querySelectorAll('#dlgService .tabpanel').forEach((p) => {
    p.classList.toggle('hidden', p.dataset.panel !== tab);
  });
  $('#btnPrev').disabled = (TAB_ORDER.indexOf(activeTab) <= 0);
  $('#btnNext').disabled = (TAB_ORDER.indexOf(activeTab) >= TAB_ORDER.length - 1);
}

let refreshAbort = null;

async function checkForUpdate() {
  try {
    const data = await api('/api/update/check');
    if (!data?.latestVersion && data?.error) { _updateInfo = { error: data.error }; return; }   // Sys. info shows why
    if (!data?.latestVersion || !STATE?.appVersion) return;
    const toNums = s => s.replace(/^v/, '').split('.').map(Number);
    const latest = toNums(data.latestVersion);
    const current = toNums(STATE.appVersion);
    let newer = false;
    for (let i = 0; i < 3; i++) {
      if ((latest[i] || 0) > (current[i] || 0)) { newer = true; break; }
      if ((latest[i] || 0) < (current[i] || 0)) break;
    }
    _updateInfo = { updateAvailable: newer, latestVersion: data.latestVersion, releaseUrl: data.releaseUrl, releaseNotes: data.releaseNotes || null, docker: !!data.docker };
    if (newer) render();
  } catch (_) { /* non-critical */ }
}

// Version of the interface loaded in this page. When the server runs another version (update by the
// button, by dpkg, from another browser tab), the page reloads once so that the new app.js / style.css
// are used — not deferred while a window (dialog) is open, so nothing being typed is lost.
let loadedAppVersion = null;
function reloadIfNewVersion() {
  const v = STATE?.appVersion;
  if (!v) return false;
  if (!loadedAppVersion) { loadedAppVersion = v; return false; }
  // The Multiplex panel is a <dialog> shown in the page (dlgMux.show()), often left open: it holds the
  // reload only while one of its fields is being edited (open, it blocked the reload after an update).
  const muxEditing = dlgMux?.open && dlgMux.contains(document.activeElement) && document.activeElement.matches('input, select, textarea');
  // New interface (ui-new.js): a window shown as a page (.nx-page) holds it only with unsaved changes (body.nx-dirty)
  if (v === loadedAppVersion || document.querySelector('dialog[open]:not(#dlgMux):not(.nx-page)') || muxEditing || document.body.classList.contains('nx-dirty')) return false;
  let done = null;
  try { done = sessionStorage.getItem('dabcastReloadedFor'); } catch { /* storage blocked */ }
  if (done === v) return false;   // already reloaded once for this version: never loop
  try { sessionStorage.setItem('dabcastReloadedFor', v); } catch { /* storage blocked */ }
  location.reload();
  return true;
}

async function refresh() {
  // Abort any previous in-flight refresh
  if (refreshAbort) refreshAbort.abort();
  refreshAbort = new AbortController();
  try {
    STATE = await api('/api/state', { signal: refreshAbort.signal });
    if (reloadIfNewVersion()) return;
    render();
    if (dlgMux.open) updateMuxRestartWarn();   // banner follows a Start / Stop while the panel is open
    maybeFetchMuxStats();
    maybeFetchDirectMeta();
    maybeFetchSysLoad();
    if (STATE.mustChangePassword && !pwdDialogShown) {
      pwdDialogShown = true;
      showAuth();
    }
  } catch (err) {
    if (err.name === 'AbortError') return; // intentionally cancelled
    const capEl = $('#capHint');
    if (capEl) {
      capEl.textContent = `API Error: ${err.message || String(err)}`;
      capEl.classList.remove('cap-ok','cap-warn','cap-bad');
      capEl.classList.add('cap-bad');
    }
  }
}


async function start() {
  try {
    await api('/api/mux/start', { method: 'POST', body: '{}' });
  } catch (err) {
    const onAir = $('#onAir');
    setText(onAir, 'FAIL');
    onAir.classList.remove('on');
    onAir.classList.add('fail');
    showToast(err.message || String(err));
    return;
  }
  await refresh();
}

async function stop() {
  if (STATE?.muxRunning && !confirm('Stop the multiplex? This interrupts the broadcast.')) return;
  await api('/api/mux/stop', { method: 'POST', body: '{}' });
  await refresh();
}

async function startDablin() {
  const h = window.location.hostname;
  const isLocal = (h === 'localhost' || h === '127.0.0.1' || h === '::1');
  if (!isLocal) {
    showToast(`Dablin opens on the server's own screen — open DABcast on the server machine at localhost:${window.location.port || 80}.`, 'error');
    return;
  }

  try {
    await api('/api/dablin/start', { method: 'POST', body: '{}' });
  } catch (err) {
    showToast(err.message || String(err), 'error');
  }
}

let _logRefreshTimer = null;
// Logs panel: the last LOG_TAIL_BYTES of the file, then only the lines appended since (X-Log-Size);
// the server answers nothing new when the file did not change. Download = the whole file.
const LOG_TAIL_BYTES = 1024 * 1024;
let _logSize = -1;        // byte of the file already received (-1 = start again from the tail)
let _logFollow = true;    // panel scrolled to the bottom: follows new lines
let _logBusy = false;
let _logGen = 0;          // bumped by _resetLogContent: an answer for the previous file / tab is thrown away
let _logCleared = '';     // Errors tab: time of the last Clear seen (X-Log-Cleared)

let _logSelFocusAt = 0;   // when the log service list got the focus (see _refreshLogContent)
async function _refreshLogContent() {
  if (_logBusy) return;
  _logBusy = true;
  const gen = _logGen;
  try {
    const level = showRawOutput ? 'DEBUG' : 'INFO';
    // Errors tab: events.log (WARN / ERROR kept for months), not the last MB of dabweb.log (~30 min with many services)
    const src = activeLogTab === 'errors' ? `&source=events&cleared=${encodeURIComponent(_logCleared)}` : '';
    const res = await fetch(`/api/logs?level=${level}&tail=${LOG_TAIL_BYTES}${src}${_logSize >= 0 ? `&since=${_logSize}` : ''}`);
    if (res.status === 401) { window.location.replace(`/login.html?next=${encodeURIComponent(window.location.pathname)}`); return; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (gen !== _logGen) return;   // tab / file changed meanwhile: a fresh request follows
    _logCleared = res.headers.get('X-Log-Cleared') ?? _logCleared;
    const size = Number(res.headers.get('X-Log-Size'));
    const append = res.headers.get('X-Log-Mode') === 'append';
    if (append && !text && size === _logSize) return;   // no new line: nothing to redraw
    LOGS_TEXT = append ? LOGS_TEXT + text : text;
    if (LOGS_TEXT.length > LOG_TAIL_BYTES * 1.5) {   // long session: keep about the tail size
      const cut = LOGS_TEXT.indexOf('\n', LOGS_TEXT.length - LOG_TAIL_BYTES);
      LOGS_TEXT = LOGS_TEXT.slice(cut + 1);
    }
    _logSize = Number.isFinite(size) ? size : -1;
    // service list open: redrawing the log moves the dialog layout and Chromium closes the list —
    // the new lines are kept and shown once a service is picked or the list loses focus (≤ 20 s)
    const sel = $('#selLogService');
    if (sel && document.activeElement === sel && Date.now() - _logSelFocusAt < 20000) return;
    renderLogs();
  } catch { /* next try in 3 s */ } finally {
    _logBusy = false;
    if (gen !== _logGen) _refreshLogContent();   // reset while this request ran: load the new tail now
  }
}
// level (Raw output) changed or log cleared: start again from the tail
function _resetLogContent() {
  _logGen++;
  _logSize = -1;
  LOGS_TEXT = '';
  _logFollow = true;
  return _refreshLogContent();
}

async function showLogs() {
  _logFollow = true;   // opens on the latest lines
  await _resetLogContent();

  // Populate service filter select
  const sel = $('#selLogService');
  if (sel && STATE?.preset?.services) {
    const prev = sel.value;
    sel.innerHTML = '<option value="">All services</option>';
    for (const svc of STATE.preset.services) {
      const opt = document.createElement('option');
      opt.value = svc.id;
      opt.textContent = svc.identity?.ps8 || svc.id;
      sel.appendChild(opt);
    }
    sel.value = prev || '';
    activeServiceFilter = sel.value;
  }

  renderLogs();
  dlgLogs.showModal();

  // Auto-refresh every 3s while dialog is open
  clearInterval(_logRefreshTimer);
  _logRefreshTimer = setInterval(_refreshLogContent, 3000);
}

dlgLogs.addEventListener('close', () => {
  clearInterval(_logRefreshTimer);
  _logRefreshTimer = null;
});

// Config export file name: ensemble (mux) label made filename-safe; falls back to the preset id
function configExportBaseName(payload) {
  const label = String(payload?.settings?.ensemble?.label || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return label || (payload?.preset?.id ? payload.preset.id.replace(/\s+/g, '_') : 'dabcast');
}

async function exportAllConfig() {
  const payload = await api('/api/export/full');
  downloadJson(`dabcast_config_${configExportBaseName(payload)}.json`, payload);
}

async function importAllConfig(file) {
  let payload = await readConfigFile(file);

  // Support raw preset files ({ id, services, ... } without settings/preset wrapper)
  if (!payload.preset && Array.isArray(payload.services)) {
    payload = { preset: payload };
  }

  if (!payload.preset) {
    throw new Error('Invalid file format (no preset in it)');
  }

  await api('/api/import/full', { method: 'POST', body: JSON.stringify(payload) });
  await refresh();
}

async function exportService(id) {
  const payload = await api(`/api/export/service/${encodeURIComponent(id)}`);
  const name = payload?.service?.identity?.ps8 || id;
  downloadJson(`dabcast_service_${name}.dct`, payload);  // Changed extension to .dct
}

async function importService(file) {
  const payload = await readConfigFile(file);

  // Check if service with this ID already exists
  const serviceId = payload?.service?.id;
  const serviceName = payload?.service?.identity?.ps8 || serviceId;

  const existing = serviceId && STATE.preset.services.find(s => s.id === serviceId);
  if (existing && STATE.muxRunning && existing.enabled !== false) {
    throw new Error(`"${serviceName}" is ON AIR — turn it OFF first to replace it`);
  }
  if (existing) {
    const overwrite = confirm(`Service "${serviceName}" already exists. Do you want to overwrite it?`);
    if (!overwrite) {
      throw new Error('Import cancelled');
    }

    // Delete existing service first
    await api(`/api/services/${serviceId}`, { method: 'DELETE' });
  }

  const res = await api('/api/import/service', { method: 'POST', body: JSON.stringify(payload) });
  await refresh();
  // Port already used here (e.g. service exported from another mux): the server assigned a free one
  const wanted = payload?.service?.network?.ediOutputTcp?.port;
  const got = res?.service?.network?.ediOutputTcp?.port;
  return wanted && got && wanted !== got ? `${serviceName}: input port ${wanted} → ${got}` : null;
}

function logLineScope(line) {
  // New format: [ISO] [LEVEL] [scope] msg  — Old format: [ISO] [scope] msg
  const m = line.match(/^\[[^\]]+\]\s+(?:\[[A-Z]+\]\s+)?\[([^\]]+)\]\s/);
  return m ? m[1] : '';
}

function logLineLevel(line) {
  const m = line.match(/^\[[^\]]+\]\s+\[([A-Z]+)\]\s+\[/);
  return m ? m[1] : 'INFO'; // old format without level → treat as INFO
}

// The log file is written in UTC ('…Z'): shown in the local time of this browser, "2026-11-23 16:52:32"
function logLocalTime(line) {
  const m = /^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\]/.exec(line);
  if (!m) return line;
  const d = new Date(m[1]);
  if (Number.isNaN(d.getTime())) return line;
  const p = (n) => String(n).padStart(2, '0');
  return `[${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}]${line.slice(m[0].length)}`;
}

// Service scope shown with its PS8: [svc:F9A3:audioenc] → [F9A3 FIP Rock:audioenc] (unknown id: unchanged)
function logServiceName(line, names) {
  return line.replace(/^(\[[^\]]+\]\s+(?:\[[A-Z]+\]\s+)?\[)svc:([^\]:]+)(?=[\]:])/, (all, head, id) => (names.has(id) ? `${head}${id} ${names.get(id)}` : all));
}

function filterLogsByTab(tab) {
  if (!LOGS_TEXT) return '';

  let lines = LOGS_TEXT.split('\n');

  // Pre-filter by service if active
  if (activeServiceFilter) {
    lines = lines.filter((line) => {
      const scope = logLineScope(line);
      return scope.includes(`svc:${activeServiceFilter}`) || scope === 'mux' || scope === 'watchdog' || scope === 'metadata' || scope === 'web' || !scope;
    });
  }

  if (tab === 'all') return lines.join('\n');

  if (tab === 'dabmux') {
    return lines.filter((line) => {
      const scope = logLineScope(line);
      return scope === 'mux' || scope.startsWith('mux:odr-dabmux');
    }).join('\n');
  }

  if (tab === 'dabmod') {   // local modulator: odr-dabmod (SDR / HackRF), hackrf_transfer, their start / watchdog lines
    return lines.filter((line) => {
      const scope = logLineScope(line);
      return scope.startsWith('mux:odr-dabmod') || scope.startsWith('mux:hackrf_transfer')
        || ((scope === 'mux' || scope === 'watchdog') && /dabmod|hackrf|SDR/i.test(line));
    }).join('\n');
  }

  if (tab === 'audio') {
    return lines.filter((line) => {
      const scope = logLineScope(line);
      return scope.includes(':audioenc') || scope.includes(':padenc');
    }).join('\n');
  }

  if (tab === 'meta') {   // metadata loop: JSON / XML / ICY fetches, titles, covers (svc:<PI>:meta)
    return lines.filter((line) => logLineScope(line).endsWith(':meta') || logLineScope(line) === 'metadata').join('\n');
  }

  if (tab === 'watchdog') {   // encoder crashes, failover to backup, return to main (probe), transmitter outputs
    return lines.filter((line) => {
      const scope = logLineScope(line);
      return scope === 'watchdog' || scope === 'probe' || scope === 'outputs' || /^svc:[^:]+$/.test(scope);
    }).join('\n');
  }

  if (tab === 'proc') {
    return lines.filter((line) => (
      line.includes('spawn:') || line.includes('stop:') || line.includes('exit:')
    )).join('\n');
  }

  if (tab === 'errors') {
    return lines.filter((line) => {
      const lvl = logLineLevel(line);
      return lvl === 'ERROR' || lvl === 'WARN' || line.includes('exit: code=');
    }).join('\n');
  }

  return lines.join('\n');
}

// Log line in colours (display only): time dimmed, level badge, station / scope, [tags], then in the message
// links, states (red / orange / green), IP addresses and numbers. The text is escaped before any colour.
const LOG_MSG_RE = new RegExp([
  /(https?:\/\/(?:(?!&quot;|&#39;)[^\s<>"'])+)/.source,
  /\b(died|dead|fail(?:ed|ure|s)?|errors?|crash(?:ed|es)?|NoData|not found|refused|timed? ?out|unreachable|killed|disconnected|lost|missing)\b/.source,
  /\b(switch(?:ing|ed)? to (?:the )?backup|underruns?|unstable|warning|retr(?:y|ying|ied)|restarting|silence|skipping)\b/.source,
  /\b(back to main|RUNNING|START SEQUENCE|started|resolved|recovered|connected|ON AIR|OK)\b/.source,
  /(\[[^\]\s][^\]]*\])/.source,
  /\b(\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?)\b/.source,
  /(?<![\w#.&;:])([+-]?\d+(?:\.\d+)?(?: ?(?:kbps|ms|s|min|h|dB|dBTP|LUFS|%|kB|MB|x|CU))?)(?![\w.])/.source,
].join('|'), 'gi');
const LOG_MSG_CLASSES = [null, null, 'lg-bad', 'lg-warnw', 'lg-good', 'lg-tag', 'lg-ip', 'lg-num'];
function logMessageHtml(msg) {
  return esc(msg).replace(LOG_MSG_RE, (all, ...g) => {
    if (g[0]) { const url = g[0].replace(/[.,;)]+$/, ''); return `<a class="lg-url" href="${url}" target="_blank" rel="noopener">${url}</a>${g[0].slice(url.length)}`; }
    const i = g.slice(0, 7).findIndex((v) => v !== undefined);
    return i > 0 ? `<span class="${LOG_MSG_CLASSES[i + 1]}">${all}</span>` : all;
  });
}
// Message of a line in the language of the interface (display only, the file stays in English): the lines written by
// DABcast; DEBUG lines and the output of the ODR tools are left as they are
const LOG_LINE_RE = /^(\[[^\]]+\])(\s+)(?:\[([A-Z]+)\]\s+)?(?:\[([^\]]+)\]\s?)?(.*)$/;
function logMessageShown(line) {
  const m = LOG_LINE_RE.exec(line);
  return !m ? line : m[3] === 'DEBUG' || !m[5] ? m[5] : (window.DABCAST_I18N?.log?.(m[5]) ?? m[5]);
}
function logLineHtml(line) {
  const m = LOG_LINE_RE.exec(line);
  if (!m) return `<span class="lg-line">${logMessageHtml(line)}</span>`;
  const [, ts, , lvl, scope, msg] = m;
  const lv = (lvl || 'INFO').toLowerCase();
  const svc = scope && (/^svc:/.test(scope) || /^[0-9A-F]{4} /.test(scope));
  const scopeHtml = scope ? `<span class="${svc ? 'lg-svc' : 'lg-scope'}">[${esc(scope)}]</span> ` : '';
  const lvlHtml = lvl ? `<span class="lg-lvl lg-lvl-${esc(lv)}">${esc(lvl)}</span> ` : '';
  const shown = logMessageShown(line);   // translated: the original on hover
  return `<span class="lg-line lg-l-${esc(lv)}"${shown !== msg ? ` title="${esc(msg)}"` : ''}><span class="lg-ts">${esc(ts)}</span> ${lvlHtml}${scopeHtml}${logMessageHtml(shown)}</span>`;
}

// Tab with no line: say so (an empty black box looked broken)
const LOG_EMPTY_TEXT = {
  errors: '✓ No warning or error — everything is OK.',
  proc: '✓ No process started, stopped or exited in this log — nothing to report.',
  watchdog: '✓ No watchdog event — no encoder stop, no switch to backup.',
  dabmod: 'No odr-dabmod / SDR line (no local modulator in use).',
};
function renderLogs() {
  document.querySelectorAll('.logs-tabs .tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.logtab === activeLogTab);
  });
  const pre = $('#logsPre');
  const names = new Map((STATE?.preset?.services || []).filter((s) => String(s.identity?.ps8 || '').trim()).map((s) => [String(s.id), String(s.identity.ps8).trim()]));
  let lines = filterLogsByTab(activeLogTab).split('\n').map((l) => logServiceName(logLocalTime(l), names));   // after the tab filters (they read the raw lines)
  const q = ($('#logSearch')?.value || '').trim().toLowerCase();
  if (q) lines = lines.filter((l) => l.toLowerCase().includes(q) || logMessageShown(l).toLowerCase().includes(q));   // English or shown language
  const count = $('#logCount');
  if (count) count.textContent = q ? `${lines.filter(Boolean).length} line(s)` : '';
  // one block per line, coloured by part (logLineHtml); copy keeps the plain text
  const shown = lines.filter(Boolean);
  pre.innerHTML = shown.length ? shown.map(logLineHtml).join('') : `<span class="lg-empty">${esc(q ? `No line matches “${q}”.` : (LOG_EMPTY_TEXT[activeLogTab] || 'No line in this tab.'))}</span>`;
  if (_logFollow) pre.scrollTop = pre.scrollHeight;   // at the bottom: follow; scrolled up: stay
  renderLogHistory();
}
// Errors tab: says from when its history goes (events.log, kept for months), so it is clear why it reaches
// further back than the other tabs (last MB of dabweb.log only)
function renderLogHistory() {
  const el = $('#logHistory');
  if (!el) return;
  el.hidden = activeLogTab !== 'errors';
  if (el.hidden) return;
  const p = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  const first = /^\[(\d{4}-\d\d-\d\dT[^\]]+Z)\]/m.exec(LOGS_TEXT || '');
  const cleared = Number(_logCleared) > 0 ? new Date(Number(_logCleared)) : null;
  // after a Clear: complete since the Clear (older lines hidden); else since the first line received
  const since = cleared || (first ? new Date(first[1]) : null);
  el.textContent = since && !Number.isNaN(since.getTime())
    ? `Complete history: every warning and error since ${fmt(since)}${cleared ? ' (last Clear)' : ''} — the other tabs only keep the latest part of the log.`
    : 'Complete history: every warning and error, kept for months — the other tabs only keep the latest part of the log.';
}

function showMuxError(message) {
  const el = $('#muxError');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

function normalizeHex(raw, expectedLen) {
  const hex = String(raw || '').trim().replace(/^0x/i, '').toUpperCase();
  if (hex.length !== expectedLen) return null;
  if (!/^[0-9A-F]+$/.test(hex)) return null;
  return hex;
}

// Multiplex settings read by odr-dabmux/dabmod at start. Editing them ON AIR = Stop → save → Start.
const MUX_DLG_RESTART_FIELDS = ['m_ens_id','m_ecc','m_label','m_short','m_txmode','m_easydab_ip','m_easydab_port','m_edi_port','m_edi_pft','m_edi_fec','m_edi_tist_offset','m_mgmt','m_telnet',
  'm_hackrf_block','m_hackrf_txgain','m_hackrf_maxframes','m_hackrf_gainmode','m_hackrf_diggain','m_hackrf_rate'];
// only the outputs ON count: an output OFF is not in the running chain (deleting / editing it needs no restart)
// alerts (log level of a disconnection) and the order of the outputs (display only, each output is independent
// in odr-dabmux) do not touch the broadcast: never ask for a restart
const onOutputsJson = (list) => JSON.stringify(list.filter((o) => o.enabled !== false).map(({ alerts, ...o }) => o)
  .sort((a, b) => String(a.id).localeCompare(String(b.id))));
let muxRestartSnapshot = null;  // field values when the Multiplex panel opened (compared only ON AIR)
const muxDlgFieldValues = () => [...MUX_DLG_RESTART_FIELDS.map((id) => {
  const el = document.getElementById(id);
  return !el ? '' : el.type === 'checkbox' ? String(el.checked) : el.value;
}), onOutputsJson(NET_OUTPUTS), String($('#m_net_pft')?.checked), $('#m_net_fec')?.value, $('#m_net_tist')?.value];   // NETWORK outputs too
const muxDlgFieldsChanged = () => Boolean(muxRestartSnapshot && STATE?.muxRunning
  && muxDlgFieldValues().some((v, i) => v !== muxRestartSnapshot[i]));
function updateMuxRestartWarn() {
  document.getElementById('muxRestartWarn')?.classList.toggle('hidden', !muxDlgFieldsChanged());
  const hint = document.getElementById('muxLockHint');   // the mux may have been started / stopped since the panel opened
  setText(hint, STATE?.muxRunning ? 'ON AIR: changing ensemble or output settings restarts the multiplex on save' : '');
}

function openMuxDialog() {
  const locked = STATE.muxRunning;
  setText($('#muxLockHint'), locked ? 'ON AIR: changing ensemble or output settings restarts the multiplex on save' : '');
  showMuxError('');

  // ensemble (afficher sans préfixe 0x)
  $('#m_ens_id').value = (STATE.settings.ensemble.idHex || '').replace(/^0x/i, '');
  $('#m_ecc').value = (STATE.settings.ensemble.eccHex || '').replace(/^0x/i, '');
  updateEccTitle();
  updateEnsHint();
  $('#m_label').value = STATE.settings.ensemble.label || '';
  $('#m_short').value = STATE.settings.ensemble.shortlabel || '';
  updateMuxLabelCounts();

  // ports / tx
  // TX mode is always "Network outputs" now: a legacy mode (EASYDAB / EDI / HACKRF) is shown as the
  // equivalent outputs (see netOutputsFromLegacy). Nothing changes on the server until Save.
  $('#m_txmode').value = 'NETWORK';
  $('#m_easydab_ip').value = STATE.settings.dabmux.easyDabOutput?.ip || '0.0.0.0';
  $('#m_easydab_port').value = STATE.settings.dabmux.easyDabOutput?.port || 18081;
  $('#m_edi_port').value = STATE.settings.dabmux.ediTcpListenPort || 13000;
  $('#m_edi_pft').checked = STATE.settings.dabmux.ediPftEnabled === true;
  $('#m_edi_fec').value = STATE.settings.dabmux.ediFec ?? 2;
  $('#m_edi_tist_offset').value = STATE.settings.dabmux.ediTistOffsetSec ?? 0;
  $('#m_mgmt').value = STATE.settings.dabmux.managementPort || 12720;
  $('#m_telnet').value = STATE.settings.dabmux.telnetPort || 12721;
  $('#m_autostart').checked = STATE.settings.autoStart ?? false;
  // NETWORK mode: outputs list (empty = pre-filled from the current mode when NETWORK is chosen)
  const savedNetwork = String(STATE.settings.dabmux.txMode || '').toUpperCase() === 'NETWORK';
  NET_OUTPUTS = savedNetwork ? (STATE.settings.dabmux.outputs || []).map((o) => ({ ...o })) : [];
  $('#m_net_pft').checked = STATE.settings.dabmux.ediOptions?.pft === true;
  $('#m_net_fec').value = STATE.settings.dabmux.ediOptions?.fec ?? 2;
  $('#m_net_tist').value = STATE.settings.dabmux.tistOffsetSec ?? 0;
  if (!savedNetwork) NET_OUTPUTS = netOutputsFromLegacy();   // what the legacy mode sends today, as outputs
  // a HackRF output (hackrf_transfer chain) is shown as the SDR HackRF; saved as such at the next Save
  const preConversion = onOutputsJson(NET_OUTPUTS);
  const hackrfConverted = NET_OUTPUTS.some((o) => o.type === 'hackrf');
  NET_OUTPUTS = NET_OUTPUTS.map((o) => (o.type === 'hackrf' ? hackrfToSdr(o) : o));
  renderNetOutputs();

  // HackRF fields
  const hackrf = STATE.settings.dabmux?.hackrf || {};
  const blockSel = $('#m_hackrf_block');
  if (blockSel) {
    blockSel.innerHTML = '';
    for (const ch of Object.keys(DAB_FREQ_TABLE)) {
      const freqMHz = (DAB_FREQ_TABLE[ch] / 1e6).toFixed(3);
      const opt = document.createElement('option');
      opt.value = ch;
      opt.textContent = `${ch} (${freqMHz} MHz)`;
      if (ch === (hackrf.dabBlock || '7A')) opt.selected = true;
      blockSel.appendChild(opt);
    }
  }
  $('#m_hackrf_txgain').value = hackrf.txGain ?? 47;
  $('#m_hackrf_maxframes').value = hackrf.maxFramesQueued ?? 580;
  $('#m_hackrf_gainmode').value = String(hackrf.gainmode ?? 2);
  $('#m_hackrf_diggain').value = hackrf.digitalGain ?? 1;
  $('#m_hackrf_rate').value = String(hackrf.rate || 4096000);

  // ON AIR: fields stay editable; saving a change restarts the mux (see saveMuxSettings)
  MUX_DLG_RESTART_FIELDS.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = false;
  });
  // always taken: the panel stays open in the page, the mux may be started after it was opened
  muxRestartSnapshot = muxDlgFieldValues();
  // ON AIR, the converted HackRF counts as a change: applied by a restart (new chain), never silently
  if (hackrfConverted) muxRestartSnapshot[MUX_DLG_RESTART_FIELDS.length] = preConversion;
  updateMuxRestartWarn();

  updateTxModeVisibility();
  // shown in the page (Multiplex panel above the services), not as a modal window
  dlgMux.show();
  // show() focuses the first field (ensemble ID): on a phone that opens the keyboard and iOS zooms in
  // (field text below 16 px). The panel itself takes the focus instead, in the same click.
  dlgMux.focus({ preventScroll: true });
  $('#muxPanel')?.classList.add('open');
  netStartStatus();
}
// ECC field shows the code only (E1): the countries are in its tooltip and in the drop-down list
function updateEccTitle() {
  const sel = $('#m_ecc');
  if (sel) sel.title = sel.selectedOptions[0]?.dataset.full || sel.value;
}
$('#m_ecc')?.addEventListener('change', updateEccTitle);
// Live hint for the Ensemble ID (format still enforced on save): 4 hex digits, first digit = country
// code (never 0), normally the same country digit as the PI codes of the services
function updateEnsHint() {
  const el = $('#ensHint');
  if (!el) return;
  const raw = $('#m_ens_id')?.value.trim() || '';
  const id = normalizeHex(raw, 4);
  const digits = (STATE?.preset?.services || []).map((s) => normalizePiValue(s.identity?.pi || s.id)?.replace(/^0x/i, '')[0]).filter(Boolean);
  const common = digits.sort((a, b) => digits.filter((d) => d === b).length - digits.filter((d) => d === a).length)[0];
  // full sentence on its own line under the row (the short badge beside the label was unreadable)
  const msg = !raw ? '' : !id ? '⚠ Ensemble ID: 4 hexadecimal digits (0-9, A-F), e.g. F401'
    : id[0] === '0' ? '⚠ Ensemble ID: the first digit is the country code (with the ECC), it cannot be 0'
      : common && id[0] !== common ? `⚠ Ensemble ID starts with ${id[0]}, but the services' PI codes mostly start with ${common}: the first digit is the country code, normally the same (e.g. F for France)` : '';
  el.textContent = msg;
  el.classList.toggle('over', Boolean(msg));
  el.style.display = msg ? '' : 'none';   // inline: .field-note's display:block would beat .hidden
}
$('#m_ens_id')?.addEventListener('input', updateEnsHint);
// Multiplex Short label / Label: counters + live hint of the PS8 ⊂ PS16 rule (still enforced on save)
function updateMuxLabelCounts() {
  const short = $('#m_short')?.value || '', label = $('#m_label')?.value || '';
  const cs = $('#mShortCount'), cl = $('#mLabelCount');
  if (cs) cs.textContent = `${short.length} / 8`;
  if (!cl) return;
  const bad = shortLabelMismatch(short.trim(), label.trim());
  cl.textContent = `${bad ? '⚠ PS8 not in PS16 · ' : ''}${label.length} / 16`;
  cl.classList.toggle('over', bad);
  cl.title = bad ? 'The Label (PS16) must contain all characters of the Short label (PS8), in the same order' : '';
}
['m_short', 'm_label'].forEach((id) => document.getElementById(id)?.addEventListener('input', updateMuxLabelCounts));
// Multiplex panel: the summary line (ensemble + transmitters) unfolds / folds the settings
function toggleMuxPanel(scroll = false) {
  if (dlgMux.open) { dlgMux.close(); return; }
  if (STATE?.mustChangePassword) return;   // like the other settings: locked until the default password is changed
  openMuxDialog();
  if (scroll) $('#muxPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
dlgMux.addEventListener('close', () => $('#muxPanel')?.classList.remove('open'));
$('#muxSummary')?.addEventListener('click', (e) => { if (!e.target.closest('button')) toggleMuxPanel(); });
$('#muxSummary')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleMuxPanel(); } });

// Summary line: ensemble + one pill per transmitter output with its live state (every 5 s)
let MUX_OUT = null;   // last /api/mux/outputs answer
async function pollMuxOutputs() {
  try { MUX_OUT = await api('/api/mux/outputs'); } catch { /* best effort */ }
  renderMuxSummary();
}
function muxOutState(o, running) {
  if (!running) return ['', 'off air'];
  if (o.enabled === false) return ['', 'OFF'];
  if (o.type === 'edi-udp') return ['ok', `sending to ${o.destination}:${o.port}`];
  if (o.type === 'edi-srt') return srtOutState(o);
  if (o.type === 'hackrf' || o.type === 'sdr') {
    if (o.local?.failing) return ['err', 'device seems unplugged — not transmitting, DABcast retries every 30 s (see Logs)'];
    return o.local?.dabmod && o.local?.hackrf ? ['ok', `transmitting on ${o.dabBlock}`] : ['warn', `${o.type === 'sdr' ? 'SDR' : 'HackRF'} chain stopped`];
  }
  return o.connected?.length ? ['ok', `${o.connected.length} connected: ${o.connected.join(', ')}`] : ['warn', 'no transmitter connected'];
}
// EDI over SRT output (ON AIR): relay running, transmitter connected — from /api/mux/outputs (o.srt)
function srtOutState(o) {
  const s = o.srt;
  if (!s) return ['', 'not applied yet (save to apply)'];
  const since = s.sinceMs ? ` since ${new Date(s.sinceMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  if (!s.running) return ['err', `SRT relay not running${s.error ? `: ${s.error}` : ''}${s.restarts ? ' — restarting' : ''} (see Logs)`];
  if (s.connected) return ['ok', `transmitter connected (SRT)${since}`];
  if (s.rejectMs && Date.now() - s.rejectMs < 120000) return ['err', 'a transmitter was refused: wrong passphrase (or none) — the same passphrase is needed on both ends'];
  return ['warn', `waiting for the transmitter (SRT listener, UDP port ${o.port})${s.restarts ? ` · relay restarted ${s.restarts}×` : ''}`];
}
// Orange banner on the Multiplex line: changes saved ON AIR, waiting for a multiplex restart
function renderPendingMux() {
  const btn = $('#muxPendingBtn');
  if (!btn || !STATE) return;   // the outputs may answer before the first state
  const pend = STATE?.pendingMux || {};
  // each service that changes place counts as one change ('moved'); services = those with other changes
  const nMoved = Object.values(pend).some((ch) => 'ui.order' in ch) ? movedServices().length : 0;
  const nSvc = Object.values(pend).filter((ch) => Object.keys(ch).some((p) => p !== 'ui.order')).length;
  const n = Object.values(pend).reduce((a, ch) => a + Object.keys(ch).filter((p) => p !== 'ui.order').length, 0) + nMoved;
  btn.classList.toggle('hidden', !n);
  const planned = plannedTotalCu(), max = STATE.preset?.capacity?.maxCu ?? 864;
  // over capacity (e.g. SPI bit rate raised after): the restart would keep the previous settings — said here, in red
  btn.classList.toggle('over', n > 0 && planned > max);
  if (n) setText(btn, planned > max
    ? `⚠ ${n} change${n > 1 ? 's' : ''} waiting · ${planned} / ${max} CU after restart — TOO MUCH: they would not be applied, free some CU`
    : `⚠ ${n} change${n > 1 ? 's' : ''}${nSvc ? ` (${nSvc} service${nSvc > 1 ? 's' : ''}${nMoved ? ` + ${nMoved} moved` : ''})` : nMoved ? ` (${nMoved} service${nMoved > 1 ? 's' : ''} moved)` : ''} waiting · ${planned} / ${max} CU after restart — restart the multiplex to apply`);
  if ($('#dlgPendingMux')?.open) renderPendingMuxList();
}
function renderPendingMuxList() {
  const pend = STATE?.pendingMux || {};
  const rows = Object.entries(pend).filter(([, ch]) => Object.keys(ch).some((p) => p !== 'ui.order')).map(([id, ch]) => {
    const svc = STATE.preset?.services?.find((x) => x.id === id);
    const fmt = (p, v) => (p === 'enabled' ? (v === false ? 'OFF' : 'ON') : p === 'linking' ? linkSummary(v) : String(v ?? '—'));
    const items = Object.entries(ch).filter(([p]) => p !== 'ui.order').map(([p, v]) => `<li>${esc(PENDING_MUX_UI[p]?.[1] || p)}: <span class="muted">${esc(fmt(p, pathGet(svc, p)))}</span> → <b>${esc(fmt(p, v))}</b></li>`).join('');
    return `<div class="pending-svc"><div class="pending-head"><b>${esc(svc?.identity?.ps8 || id)}</b> <span class="muted">${esc(id)}</span>
      <button type="button" class="btn btn-sm" data-discard="${esc(id)}">Discard</button></div><ul>${items}</ul></div>`;
  });
  // new service order (drag & drop / ▲ ▼ ON AIR): one block, positions now → after the restart
  const moved = movedServices();
  if (moved.length) rows.unshift(`<div class="pending-svc"><div class="pending-head"><b>Service order</b> <span class="muted">position in the list</span>
      <button type="button" class="btn btn-sm" data-discard-order="1">Discard</button></div><ul>${moved.map(([s, a, b]) =>
      `<li>${esc(s.identity?.ps8 || s.id)}: <span class="muted">${a}</span> → <b>${b}</b></li>`).join('')}</ul></div>`);
  const cap = STATE.preset?.capacity || { totalCu: 0, maxCu: 864 };
  const capLine = rows.length ? `<p class="pending-cap">Capacity: ${cap.totalCu} → <b>${plannedTotalCu()}</b> / ${cap.maxCu} CU after the restart</p>` : '';
  $('#pendingMuxList').innerHTML = capLine + (rows.join('') || '<p class="muted">Nothing waiting.</p>');
}
async function askDeferChoice(title = 'These changes need a multiplex restart') {
  const dlg = $('#dlgDeferChoice');
  dlg.querySelector('.modal-title').textContent = title;
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(['now', 'later'].includes(dlg.returnValue) ? dlg.returnValue : ''), { once: true }));
}
$('#muxPendingBtn')?.addEventListener('click', () => { renderPendingMuxList(); $('#dlgPendingMux').showModal(); });
$('#pendingMuxList')?.addEventListener('click', async (e) => {
  if (e.target.closest('[data-discard-order]')) {
    try { await api('/api/mux/pending?field=ui.order', { method: 'DELETE' }); await refresh(); renderPendingMuxList(); } catch (err) { showToast(err.message || String(err)); }
    return;
  }
  const id = e.target.closest('[data-discard]')?.dataset.discard;
  if (!id) return;
  try { await api(`/api/mux/pending?id=${encodeURIComponent(id)}`, { method: 'DELETE' }); await refresh(); renderPendingMuxList(); } catch (err) { showToast(err.message || String(err)); }
});
$('#btnPendingDiscard')?.addEventListener('click', async () => {
  if (!confirm('Discard every change waiting for a multiplex restart?')) return;
  try { await api('/api/mux/pending', { method: 'DELETE' }); $('#dlgPendingMux').close(); await refresh(); } catch (err) { showToast(err.message || String(err)); }
});
$('#btnPendingApply')?.addEventListener('click', async () => {
  if (!confirm('Restart the multiplex now?\nALL services go off air for a few seconds.')) return;
  $('#dlgPendingMux').close();
  try {
    await api('/api/mux/stop', { method: 'POST', body: '{}' });   // the waiting changes are applied when the mux is off
    await api('/api/mux/start', { method: 'POST', body: '{}' });
  } catch (err) { showToast(`Multiplex restart FAILED — press Start: ${err.message || err}`); }
  await refresh();
});

// Edit several services (dlgBulk): the settings ticked are sent to each service ticked with the same PATCH as the
// service form (ON AIR: Restart now = Stop → PATCH → Start, Apply later = deferMux). Values shown = the service as
// it will be after the restart (changes waiting included). Display / client only: nothing new on the server.
// [key of the bk_ fields, preset path, value read from the field, applies to a ZMQ / EDI direct input, default]
const BULK_FIELDS = [
  ['br', 'dab.bitrateKbps', Number, true, 88],
  ['prot', 'dab.protectionLevel', Number, true, 3],
  ['codec', 'audio.codec', String, false, 'HE-AAC v1 (SBR)'],
  ['sr', 'audio.sampleRateHz', Number, false, 48000],
  ['pad', 'dab.padSize', Number, false, 58]
];
const BULK_SRC = { GSTREAMER: 'GStreamer', VLC: 'VLC', ALSA: 'Sound card', AES67: 'AES67', ZMQ: 'ZMQ direct', EDI: 'EDI direct' };
let _bulkSel = new Set();   // services ticked, only while the window is open
const bulkDirect = (s) => ['ZMQ', 'EDI'].includes(String(s.input?.mode || '').toUpperCase());
function bulkPlan() {
  const set = {};
  for (const [k, p, read] of BULK_FIELDS) if ($(`#bk_${k}_on`)?.checked) set[p] = read($(`#bk_${k}`).value);
  return [...(STATE?.preset?.services || [])].sort((a, b) => plannedOrderOf(a) - plannedOrderOf(b)).map((s0) => {
    const s = withPendingMux(s0);
    const cur = {}, next = {};
    for (const [, p, , direct, def] of BULK_FIELDS) {
      cur[p] = pathGet(s, p) ?? def;
      next[p] = _bulkSel.has(s0.id) && p in set && (direct || !bulkDirect(s0)) ? set[p] : cur[p];
    }
    const changed = BULK_FIELDS.some(([, p]) => next[p] !== cur[p]);
    const cuNow = plannedCuOf(s0);
    const cuNext = changed ? estimateCu(next['dab.bitrateKbps'], next['dab.protectionLevel'], s.dab?.eepMode || 'A') : cuNow;
    return { s0, s, cur, next, changed, cuNow, cuNext, on: plannedOn(s0) };
  });
}
function renderBulk() {
  const rows = bulkPlan();
  const fmt = (r, p, show) => (r.cur[p] === r.next[p] ? esc(show(r.cur[p])) : `<span class="bulk-old">${esc(show(r.cur[p]))}</span> → <b class="bulk-new">${esc(show(r.next[p]))}</b>`);
  const kbps = (v) => `${v} kbps`, eep = (v) => `EEP ${v}`, khz = (v) => `${Number(v) / 1000} kHz`, same = (v) => String(v);
  $('#bulkRows').innerHTML = rows.map((r) => {
    const d = bulkDirect(r.s0);
    return `<tr class="${_bulkSel.has(r.s0.id) ? '' : 'bulk-off'}"><td><input type="checkbox" data-bulk-id="${esc(r.s0.id)}" ${_bulkSel.has(r.s0.id) ? 'checked' : ''} aria-label="${esc(r.s0.identity?.ps8 || r.s0.id)}" /></td>
      <td><b>${esc(r.s0.identity?.ps8 || r.s0.id)}</b>${r.on ? '' : ' <span class="muted">OFF</span>'}</td>
      <td class="muted">${esc(BULK_SRC[String(r.s0.input?.mode || '').toUpperCase()] || r.s0.input?.mode || '—')}</td>
      <td>${fmt(r, 'dab.bitrateKbps', kbps)}</td><td>${fmt(r, 'dab.protectionLevel', eep)}</td>
      <td>${d ? '—' : fmt(r, 'audio.codec', (v) => String(v).replace(/\s*\(.*\)$/, ''))}</td>
      <td>${d ? '—' : fmt(r, 'audio.sampleRateHz', khz)}</td><td>${d ? '—' : fmt(r, 'dab.padSize', same)}</td></tr>`;
  }).join('');
  $('#bulkCount').textContent = `${_bulkSel.size} of ${rows.length}`;
  const cap = STATE.preset?.capacity || { maxCu: 864, dataCu: 0 };
  const before = plannedTotalCu();
  const after = rows.reduce((a, r) => a + (r.on ? r.cuNext : 0), 0) + (cap.dataCu || 0);
  const changed = rows.filter((r) => r.changed);
  const over = after > (cap.maxCu || 864);
  const notes = [];
  if (over) notes.push(['bad', `Capacity exceeded: ${after} / ${cap.maxCu || 864} CU. Lower the bitrate or untick services.`]);
  const pad = changed.filter((r) => !bulkDirect(r.s0) && lowBitratePadWarning(r.next['dab.bitrateKbps'], r.next['audio.codec'], r.next['audio.codec'] === 'HE-AAC v2 (PS)' ? 2 : Number(r.s.audio?.channels ?? 2)));
  if (pad.length) notes.push(['warn', `No PAD at this bitrate (no DLS, no slides): ${pad.map((r) => r.s0.identity?.ps8 || r.s0.id).join(', ')}`]);
  const v2 = changed.filter((r) => !bulkDirect(r.s0) && r.next['audio.codec'] === 'HE-AAC v2 (PS)' && r.next['dab.bitrateKbps'] > 64);
  if (v2.length) notes.push(['warn', `HE-AAC v2 is meant for low bitrates: above 64 kbps HE-AAC v1 usually sounds better (${v2.map((r) => r.s0.identity?.ps8 || r.s0.id).join(', ')})`]);
  const dir = changed.filter((r) => bulkDirect(r.s0) && r.next['dab.bitrateKbps'] !== r.cur['dab.bitrateKbps']);
  if (dir.length) notes.push(['warn', `Set the same bitrate in the external encoder of: ${dir.map((r) => r.s0.identity?.ps8 || r.s0.id).join(', ')}`]);
  if (!notes.length) notes.push(changed.length ? ['ok', 'Nothing to check.'] : ['idle', 'Nothing changes: tick a setting and services.']);
  const onAir = !!STATE.muxRunning;
  $('#bulkSum').innerHTML = `<div class="bulk-cap ${over ? 'bad' : ''}">Capacity: ${before} → <b>${after}</b> / ${cap.maxCu || 864} CU</div>
    <div>Services changed: <b>${changed.length}</b></div>
    ${notes.map(([k, t]) => `<div class="bulk-${k}">${esc(t)}</div>`).join('')}
    ${onAir && changed.length ? '<div class="bulk-warn">ON AIR: these settings need a multiplex restart (all services off air for a few seconds), or wait for the next one.</div>' : ''}`;
  const block = over || !changed.length;
  $('#bulkApply').disabled = block;
  $('#bulkApply').textContent = onAir ? 'Apply and restart' : 'Apply';
  $('#bulkLater').classList.toggle('hidden', !onAir);
  $('#bulkLater').disabled = block;
  for (const [k] of BULK_FIELDS) { const el = $(`#bk_${k}`); if (el) el.disabled = !$(`#bk_${k}_on`).checked; }
}
$('#btnBulk')?.addEventListener('click', () => {
  if (!STATE?.preset?.services?.length) { showToast('No service yet'); return; }
  // nothing ticked at opening; the fields start from the first service (as it will be after the restart)
  const first = withPendingMux(STATE.preset.services[0]);
  for (const [k, p, , , def] of BULK_FIELDS) { $(`#bk_${k}_on`).checked = false; $(`#bk_${k}`).value = String(pathGet(first, p) ?? def); }
  fillBitrates($('#bk_br'), STATE.allowedBitratesKbps || [], Number(first.dab?.bitrateKbps) || 88);
  _bulkSel = new Set(STATE.preset.services.map((s) => s.id));
  renderBulk();
  $('#dlgBulk').showModal();
});
$('#dlgBulk')?.addEventListener('change', (e) => {
  const id = e.target.dataset?.bulkId;
  if (id) { if (e.target.checked) _bulkSel.add(id); else _bulkSel.delete(id); }
  renderBulk();
});
$('#bk_pad')?.addEventListener('input', renderBulk);
$('#bulkAll')?.addEventListener('click', () => { _bulkSel = new Set((STATE.preset?.services || []).map((s) => s.id)); renderBulk(); });
$('#bulkNone')?.addEventListener('click', () => { _bulkSel = new Set(); renderBulk(); });
async function bulkApply(later) {
  // services whose capacity goes down first: each saved step stays within the multiplex
  const rows = bulkPlan().filter((r) => r.changed).sort((a, b) => (a.cuNext - a.cuNow) - (b.cuNext - b.cuNow));
  if (!rows.length) return;
  const onAir = !!STATE.muxRunning;
  if (onAir && !later && !confirm('Apply and restart the multiplex now?\nALL services go off air for a few seconds.')) return;
  const body = (r) => {
    const b = {};
    for (const [, p] of BULK_FIELDS) {
      if (r.next[p] === r.cur[p]) continue;
      const [a, c] = p.split('.');
      (b[a] ||= {})[c] = r.next[p];
    }
    if (b.audio?.codec === 'HE-AAC v2 (PS)') b.audio.channels = 2;   // HE-AAC v2 = stereo (refused in mono)
    if (onAir && later) b.deferMux = true;
    return b;
  };
  $('#bulkApply').disabled = true; $('#bulkLater').disabled = true;
  const failed = [];
  const save = async () => {
    for (const r of rows) {
      try { await api(`/api/services/${encodeURIComponent(r.s0.id)}`, { method: 'PATCH', body: JSON.stringify(body(r)) }); }
      catch (err) { failed.push(`${r.s0.identity?.ps8 || r.s0.id}: ${err.message || err}`); }
    }
  };
  try {
    if (onAir && !later) {
      await api('/api/mux/stop', { method: 'POST', body: '{}' });
      await save();
      try { await api('/api/mux/start', { method: 'POST', body: '{}' }); }
      catch (err) { failed.unshift(`Multiplex restart FAILED — press Start: ${err.message || err}`); }
    } else await save();
  } catch (err) { failed.unshift(err.message || String(err)); }
  $('#dlgBulk').close();
  await refresh();
  const ok = rows.length - failed.filter((f) => !f.startsWith('Multiplex')).length;
  if (failed.length) alert(`${ok} of ${rows.length} services changed.\n\n${failed.join('\n')}`);
  else showToast(onAir && later ? `${ok} services saved — applied at the next multiplex restart` : `${ok} services changed`, 'success');
}
$('#bulkApply')?.addEventListener('click', () => bulkApply(false));
$('#bulkLater')?.addEventListener('click', () => bulkApply(true));

// 'Start mux at boot' button of the summary line: settings.autoStart, saved at once (PATCH, no restart)
function renderAutoStartBtn() {
  const b = $('#muxAutoStartBtn');
  if (!b || b.disabled) return;
  const on = !!STATE?.settings?.autoStart;
  b.classList.toggle('on', on); b.classList.toggle('off', !on);
  setText(b, `Start mux at boot · ${on ? 'ON' : 'OFF'}`);
  b.setAttribute('aria-pressed', String(on));
}
$('#muxAutoStartBtn')?.addEventListener('click', async (e) => {
  const b = e.currentTarget;
  const on = !STATE?.settings?.autoStart;
  b.disabled = true;
  try {
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ autoStart: on }) });
    if (STATE?.settings) STATE.settings.autoStart = on;
    $('#m_autostart').checked = on;   // the panel's Save sends it too
  } catch (err) {
    showToast(`Start mux at boot: ${err.message || err}`);
  } finally {
    b.disabled = false;
    renderAutoStartBtn();
  }
});
function renderMuxSummary() {
  renderPendingMux();
  renderAutoStartBtn();
  const ens = STATE?.settings?.ensemble;
  const el = $('#muxSumEns');
  if (ens) setText(el, `${ens.label || ''} · ${ens.idHex || ''} · ECC ${String(ens.eccHex || '').replace(/^0x/i, '')}`);
  const tx = $('#muxSumTx');
  if (!tx) return;
  const outs = MUX_OUT?.outputs || [];
  const txHtml = outs.length
    ? outs.map((o) => { const [cls, txt] = muxOutState(o, MUX_OUT.running); return `<span class="mux-pill ${cls}" title="${esc(txt)}"><i></i><span translate="no">${esc(o.name)}</span></span>`; }).join('')
    : '<span class="muted">no transmitter output — click to add one</span>';
  if (tx._last !== txHtml) { tx.innerHTML = txHtml; tx._last = txHtml; }
}
pollMuxOutputs();
setInterval(pollMuxOutputs, 5000);

function updateTxModeVisibility() {
  const mode = ($('#m_txmode')?.value || 'EASYDAB').toUpperCase();
  document.querySelectorAll('.network-only').forEach((el) => el.classList.toggle('hidden', mode !== 'NETWORK'));
  // first switch to "Network outputs": start from what the current mode sends (same ports)
  if (mode === 'NETWORK' && !NET_OUTPUTS.length) { NET_OUTPUTS = netOutputsFromLegacy(); renderNetOutputs(); }
  document.querySelectorAll('.easydab-only').forEach((el) => el.classList.toggle('hidden', mode !== 'EASYDAB'));
  document.querySelectorAll('.edi-only').forEach((el) => el.classList.toggle('hidden', mode !== 'EDI'));
  document.querySelectorAll('.usrp1-only').forEach((el) => el.classList.toggle('hidden', mode !== 'USRP1'));
  document.querySelectorAll('.hackrf-only').forEach((el) => el.classList.toggle('hidden', mode !== 'HACKRF'));
}

// ── Multiplex dialog: transmitter outputs of the NETWORK mode (server: odr/outputs.js) ──
let NET_OUTPUTS = [];          // outputs being edited (saved as settings.dabmux.outputs)
const NET_OPEN = new Set();    // ids of the outputs shown unfolded (folded by default, a new output opens)
let netStatusTimer = null;     // connection state polling while the dialog is open
const NET_TYPE_LABEL = { 'edi-srt': 'EDI/SRT', 'edi-udp': 'EDI/UDP', 'edi-tcp': 'EDI/TCP', zmq: 'ZMQ', 'eti-tcp': 'ETI/TCP', hackrf: 'HackRF', sdr: 'SDR' };
// SoapySDR devices of the SDR output: starting values applied when the device is chosen (same as
// SDR_DEVICES of server/src/odr/outputs.js). Tested on real hardware: HackRF only.
const SDR_DEVICE_UI = {
  hackrf: { label: 'HackRF', txGain: 61, maxTxGain: 61, masterClockRate: 0, bandwidth: 1750000 },
  lime: { label: 'LimeSDR (not tested)', txGain: 40, masterClockRate: 32768000, bandwidth: 0 },
  bladerf: { label: 'BladeRF (not tested)', txGain: 20, masterClockRate: 0, bandwidth: 0 },
  plutosdr: { label: 'PlutoSDR (not tested)', txGain: 40, masterClockRate: 0, bandwidth: 0 },
  custom: { label: 'Other (SoapySDR args)', txGain: 20, masterClockRate: 0, bandwidth: 0 },
};
// HackRF output saved before the SDR output (odr-dabmod → FIFO → hackrf_transfer) → the same HackRF as an
// SDR output (odr-dabmod drives it through SoapySDR): same level (VGA + the 14 dB amplifier of -a 1)
const hackrfToSdr = (o) => ({ id: o.id, name: o.name, enabled: o.enabled !== false, type: 'sdr', port: o.port, device: 'hackrf', deviceArgs: '',
  dabBlock: o.dabBlock || '7A', txGain: (Number(o.txGain ?? 47) || 0) + 14, masterClockRate: 0, txAntenna: '', bandwidth: 1750000,
  maxFramesQueued: o.maxFramesQueued ?? 580, gainmode: o.gainmode ?? 2, digitalGain: o.digitalGain ?? 1, rate: o.rate || 4096000 });
const NET_HELP = {
  'edi-udp': 'DABcast sends EDI to the transmitter: set its EDI input to UDP, port below (multicast: join the group). Use PFT / FEC.',
  'edi-srt': 'EDI over SRT, listener: the transmitter (SRT caller) connects to this server, EDI with PFT inside (PFT is always on for this output: an SRT packet is smaller than an EDI frame). SRT retransmits lost packets within the latency — use the same latency and passphrase on the transmitter (the larger latency applies). Passphrase: optional, 10-79 characters, encrypts the stream (AES). DABcast runs srt-live-transmit (package srt-tools) with the multiplex and restarts it if it stops. Internal port: EDI/UDP from odr-dabmux to the relay on 127.0.0.1, any free port.',
  'edi-tcp': 'The transmitter, a digris-edi-tcp-converter or a remote odr-dabmod connects to this server on this port (EDI over TCP).',
  zmq: 'The EasyDAB V2 (or ODR-DabMod) connects to this server on this port (ZMQ client).',
  'eti-tcp': 'The receiver connects to this server on this port and reads raw ETI.',
  sdr: 'SDR plugged into this server: odr-dabmod modulates (through the internal EDI port) and drives it through SoapySDR, one process (the device needs its SoapySDR module, see Check device). Apply now = DAB block, TX gain, digital gain and gain mode changed while ON AIR, without restarting the multiplex. TX gain = SoapySDR overall gain in dB: HackRF 0-61 (VGA 0-47 + 14 dB amplifier), other devices: their own range — devices other than the HackRF are not tested yet, start low. Master clock 0 = driver default (LimeSDR: 32768000). PlutoSDR: Band III (174-240 MHz) is below the stock 325 MHz limit. Extra args: e.g. serial=… to pick one device. Only one SDR output.',
  hackrf: 'HackRF plugged into this server: odr-dabmod modulates (through the internal EDI port) and hackrf_transfer transmits — same chain and settings as the HackRF TX mode. Only one HackRF output.',
};
const serverHost = () => location.hostname || 'this server';
function netNextPort(from) {
  const used = new Set(NET_OUTPUTS.filter((o) => o.type !== 'edi-udp').map((o) => Number(o.port)));
  NET_OUTPUTS.forEach((o) => { if (o.type === 'edi-srt') used.add(Number(o.localPort)); });
  let p = from;
  while (used.has(p)) p++;
  return p;
}
function netNewId(type) {
  const base = type.replace(/[^a-z]/g, '');
  let i = 1;
  while (NET_OUTPUTS.some((o) => o.id === `${base}${i}`)) i++;
  return `${base}${i}`;
}
// same as outputsFromLegacy() on the server, from the values shown in the dialog
function netOutputsFromLegacy() {
  const dm = STATE.settings.dabmux || {};
  const was = String(dm.txMode || 'EASYDAB').toUpperCase();
  if (was === 'EDI') {   // same port, same PFT / FEC and TIST offset (GatesAir profile)
    $('#m_net_pft').checked = dm.ediPftEnabled === true;
    $('#m_net_fec').value = dm.ediFec ?? 2;
    $('#m_net_tist').value = dm.ediTistOffsetSec ?? 0;
    return [{ id: 'edi', name: 'EDI', enabled: true, type: 'edi-tcp', port: Number(dm.ediTcpListenPort) || 13000 }];
  }
  if (was === 'EASYDAB') return [{ id: 'easydab', name: 'EasyDAB V2', enabled: true, type: 'zmq', ip: dm.easyDabOutput?.ip || '0.0.0.0', port: Number(dm.easyDabOutput?.port) || 18081, allowMetadata: false }];
  if (was === 'HACKRF') {   // same chain: odr-dabmod on the same internal EDI port, same settings
    const hk = dm.hackrf || {};
    return [{ id: 'hackrf', name: 'HackRF', enabled: true, type: 'hackrf', port: Number(dm.ediTcpListenPort) || 13000, dabBlock: hk.dabBlock || '7A', txGain: hk.txGain ?? 47, maxFramesQueued: hk.maxFramesQueued ?? 580, gainmode: hk.gainmode ?? 2, digitalGain: hk.digitalGain ?? 1, rate: hk.rate || 4096000 }];
  }
  return [];   // USRP1 (no longer offered): add an output
}
function netAdd(kind) {
  const presets = {
    'edi-udp': () => ({ type: 'edi-udp', name: 'Modulator', destination: '', port: 12000, sourcePort: netNextPort(13000), source: '', ttl: 1 }),
    'edi-udp-mc': () => ({ type: 'edi-udp', name: 'Multicast', destination: '239.20.10.1', port: 12000, sourcePort: netNextPort(13000), source: '', ttl: 1 }),
    'edi-tcp': () => ({ type: 'edi-tcp', name: 'EDI/TCP', port: netNextPort(13000) }),
    'edi-srt': () => ({ type: 'edi-srt', name: 'Transmitter (SRT)', port: netNextPort(9000), latency: 2000, passphrase: '', localPort: netNextPort(12100) }),
    zmq: () => ({ type: 'zmq', name: 'EasyDAB V2', ip: '0.0.0.0', port: netNextPort(18081), allowMetadata: false }),
    'eti-tcp': () => ({ type: 'eti-tcp', name: 'ETI/TCP', ip: '0.0.0.0', port: netNextPort(9902) }),
    sdr: () => ({ type: 'sdr', name: 'HackRF', port: netNextPort(13090), device: 'hackrf', deviceArgs: '', dabBlock: '11D', txGain: 61, masterClockRate: 0, txAntenna: '', bandwidth: 1750000, maxFramesQueued: 580, gainmode: 0, digitalGain: 4, rate: 2048000 }),
  };
  const o = { enabled: true, ...presets[kind]() };
  o.id = netNewId(o.type);
  NET_OPEN.add(o.id);
  if (kind === 'edi-udp' || kind === 'edi-udp-mc') $('#m_net_pft').checked = true;                 // usual for UDP
  NET_OUTPUTS.push(o);
  renderNetOutputs();
  updateMuxRestartWarn();
}
function netField(o, i, key, label, attrs = '') {
  const v = o[key] ?? '';
  return `<label class="net-inline"><span>${label}</span><input data-net="${i}" data-key="${key}" value="${esc(String(v))}" ${attrs} /></label>`;
}
// help line of an output (also refreshed alone while its port is typed: a full redraw put the caret of the
// number field back at the start). One <span> per sentence: each one is a key of the translation
// (i18n), a single text of several sentences glued together was matched by the wrong pattern.
function netHelp(o) {
  const isEdi = o.type === 'edi-udp' || o.type === 'edi-tcp';
  const parts = [NET_HELP[o.type]];
  if (o.type === 'edi-srt') parts.push(`The transmitter calls srt://${serverHost()}:${o.port} — from the Internet: this site's public IP, with UDP port ${o.port} forwarded to this server.`);
  else if (!(o.type === 'edi-udp' || o.type === 'hackrf' || o.type === 'sdr')) parts.push(`Address: ${serverHost()}:${o.port}`);
  if (o.type === 'edi-srt') parts.push('TIST offset: shared by all outputs that use it.');
  else if (isEdi) parts.push('PFT / FEC and the TIST offset are shared by all outputs that use them (one value per multiplex in odr-dabmux).');
  else if (o.type === 'zmq' && o.allowMetadata) parts.push('TIST offset: buffer delay read by the EasyDAB V2 when timestamps are sent (2 s), shared by all outputs that use it.');
  if (o.type === 'edi-tcp') parts.push('PFT / FEC protect EDI over UDP; over TCP nothing is lost: leave them off when only TCP outputs use them (a digris-edi-tcp-converter writes every PFT fragment as an ERROR line in its log).');
  return parts.map((p) => `<span>${esc(p)}</span>`).join(' ');
}
// one line shown in the header of a folded output
function netSummary(o) {
  return netSummaryText(o) + (o.alerts === false ? ' · 🔕 no alert' : '');
}
function netSummaryText(o) {
  if (o.type === 'edi-udp') return `→ ${o.destination || '?'}:${o.port}`;
  if (o.type === 'edi-srt') return `:${o.port} · ${o.latency} ms${o.passphrase ? ' · 🔒' : ''}`;
  if (o.type === 'hackrf' || o.type === 'sdr') return `${o.dabBlock || ''} · gain ${o.txGain}`;
  return `:${o.port}`;
}
function netFold(row, folded) {
  const o = NET_OUTPUTS.find((x) => x.id === row.dataset.id);
  if (o && folded) row.querySelector('.net-sum').textContent = netSummary(o);   // values edited while open
  row.classList.toggle('folded', folded);
  row.querySelector('[data-net-fold]')?.setAttribute('aria-expanded', String(!folded));
  if (folded) NET_OPEN.delete(row.dataset.id); else NET_OPEN.add(row.dataset.id);
}
function renderNetOutputs() {
  const box = $('#netOutputs');
  if (!box) return;
  // PFT / FEC and the TIST offset are ONE value each in odr-dabmux: shown (and kept in sync) in
  // the blocks of the outputs that use them — EDI for PFT / FEC, EDI and EasyDAB with timestamps for TIST
  if (!NET_OUTPUTS.length) { box.innerHTML = '<div class="muted net-empty">No output yet: choose a type and press + Add.</div>'; return; }
  box.innerHTML = NET_OUTPUTS.map((o, i) => {
    const mc = o.type === 'edi-udp' && /^(22[4-9]|23\d)\./.test(o.destination || '');
    let fields = '';
    if (o.type === 'edi-udp') {
      fields = netField(o, i, 'destination', mc ? 'Multicast group' : 'Transmitter IP', 'placeholder="192.168.1.50" class="net-ip"')
        + netField(o, i, 'port', 'Port', 'type="number" min="1" max="65535"')
        + netField(o, i, 'sourcePort', 'Source port', 'type="number" min="1" max="65535"')
        + (mc ? netField(o, i, 'source', 'Interface IP', 'placeholder="this server" class="net-ip"') + netField(o, i, 'ttl', 'TTL', 'type="number" min="1" max="255"') : '');
    } else if (o.type === 'edi-tcp') {
      fields = netField(o, i, 'port', 'Listen port', 'type="number" min="1024" max="65535"');
    } else if (o.type === 'edi-srt') {
      fields = netField(o, i, 'port', 'SRT port (UDP)', 'type="number" min="1024" max="65535"')
        + netField(o, i, 'latency', 'Latency (ms)', 'type="number" min="20" max="8000" step="10" title="Time SRT keeps to resend lost packets (the larger of both ends applies). 2000 ms is a safe start: below, a busy server or Wi-Fi can lose EDI frames — the log reports packets dropped"')
        + netField(o, i, 'passphrase', 'Passphrase (optional)', 'maxlength="79" autocomplete="off" spellcheck="false" placeholder="none = not encrypted" title="10-79 characters: letters, digits and . _ - ~ ! * + = : / @ — the same on the transmitter"')
        + netField(o, i, 'localPort', 'Internal UDP port', 'type="number" min="1024" max="65535" title="odr-dabmux → SRT relay on 127.0.0.1"');
    } else if (o.type === 'hackrf') {
      // same choices as the HackRF fields of the HACKRF TX mode
      const sel = (key, label, optionsHtml) => `<label class="net-inline"><span>${label}</span><select data-net="${i}" data-key="${key}">${optionsHtml}</select></label>`;
      const blocks = Object.keys(DAB_FREQ_TABLE).map((ch) => `<option value="${ch}"${ch === o.dabBlock ? ' selected' : ''}>${ch} (${(DAB_FREQ_TABLE[ch] / 1e6).toFixed(3)} MHz)</option>`).join('');
      const fromSel = (id, v) => [...document.querySelectorAll(`#${id} option`)].map((op) => `<option value="${op.value}"${String(op.value) === String(v) ? ' selected' : ''}>${esc(op.textContent)}</option>`).join('');
      fields = sel('dabBlock', 'DAB block', blocks)
        + netField(o, i, 'txGain', 'TX gain (0-47)', 'type="number" min="0" max="47"')
        + sel('gainmode', 'Gain mode', fromSel('m_hackrf_gainmode', o.gainmode))
        + netField(o, i, 'digitalGain', 'Digital gain', 'type="number" min="0" max="10" step="0.1"')
        + sel('rate', 'Sample rate', fromSel('m_hackrf_rate', o.rate))
        + netField(o, i, 'maxFramesQueued', 'Max frames queued', 'type="number" min="1" max="2000"')
        + netField(o, i, 'port', 'Internal EDI port', 'type="number" min="1024" max="65535"')
        + `<span class="net-inline"><button type="button" class="btn btn-sm" data-hackrf-check>Check HackRF</button></span><span class="net-help hackrf-check-result"></span>`;
    } else if (o.type === 'sdr') {
      const sel = (key, label, optionsHtml) => `<label class="net-inline"><span>${label}</span><select data-net="${i}" data-key="${key}">${optionsHtml}</select></label>`;
      const devices = Object.entries(SDR_DEVICE_UI).map(([v, d]) => `<option value="${v}"${v === o.device ? ' selected' : ''}>${esc(d.label)}</option>`).join('');
      const blocks = Object.keys(DAB_FREQ_TABLE).map((ch) => `<option value="${ch}"${ch === o.dabBlock ? ' selected' : ''}>${ch} (${(DAB_FREQ_TABLE[ch] / 1e6).toFixed(3)} MHz)</option>`).join('');
      const fromSel = (id, v) => [...document.querySelectorAll(`#${id} option`)].map((op) => `<option value="${op.value}"${String(op.value) === String(v) ? ' selected' : ''}>${esc(op.textContent)}</option>`).join('');
      fields = sel('device', 'Device', devices)
        + netField(o, i, 'deviceArgs', o.device === 'custom' ? 'SoapySDR args' : 'Extra args', `placeholder="${o.device === 'custom' ? 'driver=…' : 'serial=… (optional)'}"`)
        + sel('dabBlock', 'DAB block', blocks)
        + (SDR_DEVICE_UI[o.device]?.maxTxGain !== undefined
          ? netField(o, i, 'txGain', `TX gain (0-${SDR_DEVICE_UI[o.device].maxTxGain})`, `type="number" min="0" max="${SDR_DEVICE_UI[o.device].maxTxGain}" step="1" title="Above the maximum the device refuses the value and transmits at gain 0"`)
          : netField(o, i, 'txGain', 'TX gain (dB)', 'type="number" min="-50" max="100" step="any"'))
        + netField(o, i, 'masterClockRate', 'Master clock (Hz)', 'type="number" min="0" step="1"')
        + netField(o, i, 'bandwidth', 'Bandwidth (Hz, 0 = auto)', 'type="number" min="0" step="1"')
        + netField(o, i, 'txAntenna', 'TX antenna', 'placeholder="default"')
        + sel('gainmode', 'Gain mode', fromSel('m_hackrf_gainmode', o.gainmode))
        + netField(o, i, 'digitalGain', 'Digital gain (≤ 4)', 'type="number" min="0.05" max="4" step="0.05" title="1 = clean signal. Above 1: more power (about +6 dB at 2, +11 dB at 4 in Var mode; Fix mode gives more) but the signal is clipped: distortion, spill on the adjacent channels. Raise the TX gain first."')
        + sel('rate', 'Sample rate', fromSel('m_hackrf_rate', o.rate))
        + netField(o, i, 'maxFramesQueued', 'Max frames queued', 'type="number" min="1" max="2000"')
        + netField(o, i, 'port', 'Internal EDI port', 'type="number" min="1024" max="65535"')
        + `<span class="net-inline"><button type="button" class="btn btn-sm" data-sdr-check="${i}">Check device</button></span><span class="net-help hackrf-check-result"></span>`
        + `<span class="net-inline"><button type="button" class="btn btn-sm btn-primary" data-sdr-apply="${i}" title="DAB block, TX gain, digital gain and gain mode: saved, and applied at once while ON AIR — no restart of the multiplex">Apply now</button></span><span class="net-help sdr-apply-result"></span>`;
    } else {
      fields = netField(o, i, 'ip', 'Listen IP', 'placeholder="0.0.0.0" class="net-ip"') + netField(o, i, 'port', 'Port', 'type="number" min="1024" max="65535"')
        + (o.type === 'zmq' ? `<label class="check-row net-inline"><input type="checkbox" data-net="${i}" data-key="allowMetadata" ${o.allowMetadata ? 'checked' : ''} /> send timestamps (metadata)</label>` : '');
    }
    if (['zmq', 'eti-tcp', 'edi-tcp', 'edi-srt'].includes(o.type)) {
      fields += `<label class="check-row net-inline net-alerts" title="Unchecked: a transmitter leaving this output is only an INFO line in the log, never an alert (Telegram / webhook) — for a receiver that disconnects on purpose, e.g. a monitor scanning the band"><input type="checkbox" data-net="${i}" data-key="alerts" ${o.alerts !== false ? 'checked' : ''} /> Alert when the transmitter disconnects</label>`;
    }
    const isEdi = o.type === 'edi-udp' || o.type === 'edi-tcp';
    if (isEdi) {
      fields += `<label class="check-row net-inline" title="Shared by all EDI outputs"><input type="checkbox" data-shared="pft" ${$('#m_net_pft').checked ? 'checked' : ''} /> PFT / FEC</label>`
        + `<label class="net-inline${$('#m_net_pft').checked ? '' : ' hidden'}" data-shared-row="fec"><span>FEC</span><input type="number" min="0" max="5" step="1" data-shared="fec" value="${esc($('#m_net_fec').value)}" /></label>`;
    }
    if (isEdi || o.type === 'edi-srt' || (o.type === 'zmq' && o.allowMetadata)) {
      fields += `<label class="net-inline"><span>TIST offset (s)</span><input type="number" min="0" max="60" step="any" data-shared="tist" value="${esc($('#m_net_tist').value)}" /></label>`;
    }
    const open = NET_OPEN.has(o.id);
    return `<div class="net-row${o.enabled ? '' : ' off'}${open ? '' : ' folded'}" data-id="${esc(o.id)}">
      <div class="net-row-head">
        <span class="net-drag" draggable="true" title="Drag to change the order of the outputs" aria-hidden="true">⋮⋮</span>
        <button type="button" class="net-fold" data-net-fold aria-expanded="${open}" title="Show / hide the settings of this output">▸</button>
        <label class="check-row" title="ON = fed by the multiplex"><input type="checkbox" data-net="${i}" data-key="enabled" ${o.enabled ? 'checked' : ''} /></label>
        <input class="net-name" data-net="${i}" data-key="name" value="${esc(o.name || '')}" maxlength="40" aria-label="Output name" />
        <span class="buf-tag">${NET_TYPE_LABEL[o.type]}</span>
        <span class="net-sum">${esc(netSummary(o))}</span>
        <span class="net-status" id="netSt_${esc(o.id)}"></span>
        <div class="spacer"></div>
        <button type="button" class="btn btn-mini net-move" data-net-move="-1" data-i="${i}" title="Move up"${i === 0 ? ' disabled' : ''}>▲</button>
        <button type="button" class="btn btn-mini net-move" data-net-move="1" data-i="${i}" title="Move down"${i === NET_OUTPUTS.length - 1 ? ' disabled' : ''}>▼</button>
        <button type="button" class="btn btn-mini" data-net-del="${i}" title="Remove this output">✕</button>
      </div>
      <div class="net-fields">${fields}</div>
      <div class="net-help">${netHelp(o)}</div>
    </div>`;
  }).join('');
}
// edits in the list → NET_OUTPUTS (numbers kept as numbers)
$('#netOutputs')?.addEventListener('input', (e) => {
  const sh = e.target.closest('[data-shared]');
  if (sh) {   // shared value: master field + the same field in every other block
    const key = sh.dataset.shared;
    const master = { pft: '#m_net_pft', fec: '#m_net_fec', tist: '#m_net_tist' }[key];
    if (key === 'pft') $(master).checked = sh.checked; else $(master).value = sh.value;
    document.querySelectorAll(`[data-shared="${key}"]`).forEach((x) => { if (x !== sh) { if (key === 'pft') x.checked = sh.checked; else x.value = sh.value; } });
    if (key === 'pft') document.querySelectorAll('[data-shared-row="fec"]').forEach((r) => r.classList.toggle('hidden', !sh.checked));
    updateMuxRestartWarn();
    return;
  }
  const el = e.target.closest('[data-net]');
  if (!el) return;
  const o = NET_OUTPUTS[Number(el.dataset.net)];
  const k = el.dataset.key;
  o[k] = el.type === 'checkbox' ? el.checked : (el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value);
  if (k === 'enabled') el.closest('.net-row').classList.toggle('off', !el.checked);
  if (k === 'device' && SDR_DEVICE_UI[o.device]) {   // SDR: starting values of the chosen device
    const d = SDR_DEVICE_UI[o.device];
    Object.assign(o, { txGain: d.txGain, masterClockRate: d.masterClockRate, bandwidth: d.bandwidth });
    if (!o.name || Object.values(SDR_DEVICE_UI).some((x) => x.label.replace(/ \(.*$/, '') === o.name) || o.name === 'SDR') o.name = d.label.replace(/ \(.*$/, '');
    renderNetOutputs();
    return updateMuxRestartWarn();
  }
  if (k === 'allowMetadata') {   // EasyDAB with timestamps: buffer delay of 2 s suggested when none is set
    if (el.checked && !(Number($('#m_net_tist').value) > 0)) $('#m_net_tist').value = 2;
    renderNetOutputs();
    return updateMuxRestartWarn();
  }
  if (k === 'port') {   // help address follows, the field itself is not redrawn (caret kept)
    const h = el.closest('.net-row')?.querySelector(':scope > .net-help');
    if (h) h.innerHTML = netHelp(o);
  }
  if (k === 'destination') {   // multicast fields follow
    const pos = el.selectionStart;
    renderNetOutputs();
    const again = document.querySelector(`[data-net="${el.dataset.net}"][data-key="${k}"]`);
    if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { /* number input */ } }
  }
  updateMuxRestartWarn();
});
$('#netOutputs')?.addEventListener('change', (e) => {
  if (!e.target.matches('[data-net]')) return;
  // SDR gains blocked to what the device accepts (HackRF above 61 dB: the value is refused, gain 0)
  const el = e.target;
  const o = NET_OUTPUTS[Number(el.dataset.net)];
  const max = el.dataset.key === 'txGain' ? SDR_DEVICE_UI[o?.device]?.maxTxGain : (el.dataset.key === 'digitalGain' && o?.type === 'sdr' ? 4 : undefined);
  if (max !== undefined && el.value !== '' && Number(el.value) > max) { el.value = max; o[el.dataset.key] = max; }
  updateMuxRestartWarn();
});
$('#netOutputs')?.addEventListener('click', (e) => {
  // the ▸ button, or anywhere on the head line but its controls (name, ON box, ⋮⋮, ▲ ▼ ✕): bigger target
  const f = e.target.closest('[data-net-fold]')
    || (e.target.closest('.net-row-head') && !e.target.closest('input, label, button, select, .net-drag') ? e.target : null);
  if (f) { const row = f.closest('.net-row'); return netFold(row, !row.classList.contains('folded')); }
  const b = e.target.closest('[data-net-del]');
  if (!b) return;
  const o = NET_OUTPUTS[Number(b.dataset.netDel)];
  if (!confirm(`Remove the output "${o?.name || 'unnamed'}"?\nIt is deleted when you save the multiplex settings.`)) return;
  NET_OUTPUTS.splice(Number(b.dataset.netDel), 1);
  renderNetOutputs();
  updateMuxRestartWarn();
});
// a field the browser refuses at Save inside a folded output: unfolded, so it can be shown and focused
$('#netOutputs')?.addEventListener('invalid', (e) => { const row = e.target.closest('.net-row.folded'); if (row) netFold(row, false); }, true);
// order of the outputs: ▲ ▼ buttons and drag & drop by the ⋮⋮ handle (saved with the panel's Save)
function netMove(from, to) {
  if (from === to || from < 0 || to < 0 || from >= NET_OUTPUTS.length || to >= NET_OUTPUTS.length) return;
  const [o] = NET_OUTPUTS.splice(from, 1);
  NET_OUTPUTS.splice(to, 0, o);
  renderNetOutputs();
  updateMuxRestartWarn();
}
$('#netOutputs')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-net-move]');
  if (!b) return;
  const from = Number(b.dataset.i);
  const to = from + Number(b.dataset.netMove);
  netMove(from, to);
  // keyboard: the focus stays on the same button of the moved output
  document.querySelector(`#netOutputs [data-net-move="${b.dataset.netMove}"][data-i="${to}"]:not([disabled])`)?.focus();
});
let _netDragFrom = -1;
const netDropClear = () => document.querySelectorAll('#netOutputs .drop-before, #netOutputs .drop-after').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
$('#netOutputs')?.addEventListener('dragstart', (e) => {
  const h = e.target.closest?.('.net-drag');
  if (!h) return;
  const row = h.closest('.net-row');
  _netDragFrom = [...row.parentNode.children].indexOf(row);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(_netDragFrom));   // Firefox starts a drag only with data
  e.dataTransfer.setDragImage(row, 20, 20);
  row.classList.add('dragging');
});
$('#netOutputs')?.addEventListener('dragover', (e) => {
  if (_netDragFrom < 0) return;
  const row = e.target.closest('.net-row');
  if (!row) return;
  e.preventDefault();
  const r = row.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  if (!row.classList.contains(after ? 'drop-after' : 'drop-before')) { netDropClear(); row.classList.add(after ? 'drop-after' : 'drop-before'); }
});
$('#netOutputs')?.addEventListener('drop', (e) => {
  if (_netDragFrom < 0) return;
  e.preventDefault();
  const row = e.target.closest('.net-row');
  const from = _netDragFrom;
  if (row) {
    const i = [...row.parentNode.children].indexOf(row);
    let to = row.classList.contains('drop-after') ? i + 1 : i;
    if (to > from) to -= 1;   // the dragged output leaves its place first
    netDropClear();
    netMove(from, to);
  }
});
$('#netOutputs')?.addEventListener('dragend', () => {
  _netDragFrom = -1;
  netDropClear();
  document.querySelectorAll('#netOutputs .net-row.dragging').forEach((r) => r.classList.remove('dragging'));
});
$('#netAdd')?.addEventListener('click', () => netAdd($('#netAddType').value));
// 'Check HackRF': hackrf_info on the server (read-only, never transmits)
async function checkHackrf(resultEl) {
  resultEl.className = 'net-help hackrf-check-result';
  resultEl.textContent = 'Checking…';
  try {
    const r = await api('/api/hackrf/check', { method: 'POST', body: '{}' });
    resultEl.textContent = `${r.ok ? '✓' : '⚠'} ${r.message}`;
    resultEl.classList.add(r.ok ? 'ok' : 'err');
  } catch (err) {
    resultEl.textContent = `⚠ ${err.message || err}`;
    resultEl.classList.add('err');
  }
}
document.getElementById('dlgMux')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-hackrf-check]');
  if (b) checkHackrf(b.closest('.net-fields, .hackrf-check-row').querySelector('.hackrf-check-result'));
  const sb = e.target.closest('[data-sdr-check]');
  if (sb) checkSdr(NET_OUTPUTS[Number(sb.dataset.sdrCheck)], sb.closest('.net-fields').querySelector('.hackrf-check-result'));
  const ab = e.target.closest('[data-sdr-apply]');
  if (ab) applySdrNow(NET_OUTPUTS[Number(ab.dataset.sdrApply)], ab.closest('.net-fields').querySelector('.sdr-apply-result'));
});
// 'Apply now' of the SDR output: DAB block, TX gain and digital gain saved and, ON AIR, applied live by
// odr-dabmod (remote control) without restarting the multiplex. Those three values then no longer
// count as changes needing a restart.
async function applySdrNow(o, resultEl) {
  if (!o || !resultEl) return;
  resultEl.className = 'net-help sdr-apply-result';
  resultEl.textContent = 'Applying…';
  try {
    const r = await api('/api/sdr/apply', { method: 'POST', body: JSON.stringify({ id: o.id, dabBlock: o.dabBlock, txGain: o.txGain, digitalGain: o.digitalGain, gainmode: o.gainmode }) });
    if (r.ok === false) throw new Error(r.error || 'not applied');
    resultEl.textContent = r.live ? `✓ Applied live: ${o.dabBlock}, TX gain ${o.txGain}, digital gain ${o.digitalGain}, gain mode ${['FIX', 'MAX', 'VAR'][o.gainmode] ?? o.gainmode}` : '✓ Saved — used at the next Start';
    resultEl.classList.add('ok');
    try {   // the restart banner compares with the values of the opening: these three are now applied
      const at = MUX_DLG_RESTART_FIELDS.length;
      const snap = JSON.parse(muxRestartSnapshot?.[at] || 'null');
      const it = Array.isArray(snap) ? snap.find((x) => x.id === o.id) : null;
      if (it) { Object.assign(it, { dabBlock: o.dabBlock, txGain: o.txGain, digitalGain: o.digitalGain, gainmode: o.gainmode }); muxRestartSnapshot[at] = JSON.stringify(snap); }
    } catch { /* banner only */ }
    updateMuxRestartWarn();
  } catch (err) {
    resultEl.textContent = `⚠ ${err.message || err}`;
    resultEl.classList.add('err');
  }
}
// 'Check device' of the SDR output: SoapySDRUtil --find on the server (read-only, never transmits)
async function checkSdr(o, resultEl) {
  if (!o || !resultEl) return;
  resultEl.className = 'net-help hackrf-check-result';
  resultEl.textContent = 'Checking…';
  try {
    const r = await api('/api/sdr/check', { method: 'POST', body: JSON.stringify({ device: o.device, deviceArgs: o.deviceArgs }) });
    resultEl.textContent = `${r.ok ? '✓' : '⚠'} ${r.message}`;
    resultEl.classList.add(r.ok ? 'ok' : 'err');
  } catch (err) {
    resultEl.textContent = `⚠ ${err.message || err}`;
    resultEl.classList.add('err');
  }
}
// connection state of each output (read-only, every 5 s while the dialog is open ON AIR)
async function refreshNetStatus() {
  if (!dlgMux.open || ($('#m_txmode').value || '') !== 'NETWORK') return;
  let st = null;
  try { st = await api('/api/mux/outputs'); } catch { return; }
  const saved = (STATE.settings.dabmux?.txMode || '') === 'NETWORK';
  for (const o of NET_OUTPUTS) {
    const el = document.getElementById(`netSt_${o.id}`);
    if (!el) continue;
    const s = (st.outputs || []).find((x) => x.id === o.id);
    let txt = '', cls = '';
    if (!st.running || !saved) txt = st.running ? 'saved settings not applied yet' : 'off air';
    else if (!o.enabled) txt = 'OFF';
    else if (o.type === 'edi-udp') { txt = `sending to ${o.destination}:${o.port}`; cls = 'ok'; }
    else if (o.type === 'edi-srt') [cls, txt] = srtOutState({ ...o, srt: s?.srt });
    else if (o.type === 'hackrf' || o.type === 'sdr') {
      const l = s?.local;
      if (l?.failing) { txt = '⚠ Device seems unplugged — NOT transmitting. DABcast retries every 30 s (see Logs › odr-dabmod / SDR)'; cls = 'err'; }
      else if (l?.driver === 'soapy') {   // odr-dabmod alone drives the HackRF (SoapySDR)
        if (l.dabmod) { txt = `transmitting on ${o.dabBlock} (odr-dabmod, SoapySDR, running)`; cls = 'ok'; }
        else { txt = 'chain stopped: odr-dabmod NOT running — see Logs'; cls = 'warn'; }
      } else if (l?.dabmod && l?.hackrf) { txt = `transmitting on ${o.dabBlock} (odr-dabmod + hackrf_transfer running)`; cls = 'ok'; }
      else { txt = `chain stopped: odr-dabmod ${l?.dabmod ? 'running' : 'NOT running'}, hackrf_transfer ${l?.hackrf ? 'running' : 'NOT running'} — see Logs`; cls = 'warn'; }
    }
    else if (!s) txt = 'not applied yet (save to apply)';
    else if (s.connected?.length) { txt = `${s.connected.length} connected: ${s.connected.join(', ')}`; cls = 'ok'; }
    else { txt = 'no transmitter connected'; cls = 'warn'; }
    setText(el, txt);
    if (el.className !== `net-status ${cls}`) el.className = `net-status ${cls}`;
  }
}
function netStartStatus() {
  clearInterval(netStatusTimer);
  refreshNetStatus();
  netStatusTimer = setInterval(() => { if (dlgMux.open) refreshNetStatus(); else clearInterval(netStatusTimer); }, 5000);
}
function netCollect() {
  return NET_OUTPUTS.map((o) => ({ ...o }));
}

// DLS length: DAB carries at most 128 characters (odr-padenc cuts longer texts)
const DLS_MAX_CHARS = 128;
function updateDlsCount() {
  const el = $('#dlsCount');
  const n = ($('#f_default_dls')?.value || '').length;
  if (!el) return;
  el.textContent = `${n} / ${DLS_MAX_CHARS}${n > DLS_MAX_CHARS ? ' — too long, cut on air' : ''}`;
  el.classList.toggle('over', n > DLS_MAX_CHARS);
}
$('#f_default_dls')?.addEventListener('input', updateDlsCount);
const META_MODE_HELP = {
  STREAM: 'Titles come from the audio stream (ICY StreamTitle), read every 5 s. The default text is sent when the stream gives no title.',
  JSON: 'Titles and covers come from a now-playing API, read every “Refresh” seconds. A track cover is sent alone while it plays.',
  PUSH: 'Your playout software sends each new item (artist, title, cover, type, duration) to DABcast: on air within a second. DL+ is added, the cover is converted to 320x240, the logo comes back after the duration or during ads.',
  NONE: 'No title source: the text below is sent as is.',
  OFF: 'No text (DLS) is sent to the encoder.',
};
function updateMetaModeVisibility() {
  const mode = ($('#f_meta_mode')?.value || 'STREAM').toUpperCase();
  document.querySelectorAll('.json-only').forEach((el) => el.classList.toggle('hidden', mode !== 'JSON'));
  document.querySelectorAll('.push-only').forEach((el) => el.classList.toggle('hidden', mode !== 'PUSH'));
  if (mode === 'PUSH') updatePushPanel();
  document.querySelectorAll('.cover-lookup-opt').forEach((el) => el.classList.toggle('hidden', mode !== 'STREAM' && mode !== 'JSON' && mode !== 'PUSH'));
  if ($('#coverLookupHint')) $('#coverLookupHint').textContent = mode === 'JSON' ? 'when the JSON gives no cover' : mode === 'PUSH' ? 'when the playout sends no cover' : 'from the "Artist - Title" of the stream';
  // covers: JSON / Push, or Stream (ICY) with 'Cover from the web'
  const covers = mode === 'JSON' || mode === 'PUSH' || (mode === 'STREAM' && $('#f_cover_lookup')?.value === 'web');
  document.querySelectorAll('.stream-cover-test').forEach((el) => el.classList.toggle('hidden', !(mode === 'STREAM' && $('#f_cover_lookup')?.value === 'web')));
  document.querySelectorAll('.cover-opt').forEach((el) => el.classList.toggle('hidden', !covers));
  document.querySelectorAll('#metaModeSeg button').forEach((b) => {
    const on = b.dataset.mode === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    // sound card source: no ICY title to read, so no "Stream (ICY)" mode
    b.disabled = Boolean($('#f_meta_mode')?.disabled) || (b.dataset.mode === 'STREAM' && ['ALSA', 'AES67'].includes($('#f_src')?.value));
  });
  const help = $('#metaModeHelp');
  if (help) help.textContent = META_MODE_HELP[mode] || '';
  const manual = mode === 'NONE';
  if ($('#dlsTextLabel')) $('#dlsTextLabel').textContent = manual ? 'Text sent on air' : 'Default text (when there is no title)';
  if ($('#dlsAllowedLabel')) $('#dlsAllowedLabel').textContent = manual ? 'Send this text' : 'Send default text';
  // 'None' sends no DLS: no text block; manual text is always sent ('None' covers 'No')
  $('#metaTextCard')?.classList.toggle('hidden', mode === 'OFF');
  $('#dlsAllowedLabel')?.parentElement?.classList.toggle('hidden', manual);
  updateMetaSummaries();   // folded 'Titles source' shows the button just made active
}
// 'Push (API)': request examples for this service + API keys (shown once when created): the key of this
// station (pushes to it only) and the optional key for all stations
let _pushKeyShown = null;   // { scope: <service id> | '*', key } — the key just created, shown in the examples
function updatePushPanel() {
  const ref = editingId || String($('#f_pi')?.value || '').trim().toUpperCase().replace(/^0X/, '') || 'SERVICE';
  const base = `${location.origin}/api/push/${ref}`;
  const shown = _pushKeyShown && (_pushKeyShown.scope === '*' || _pushKeyShown.scope === editingId) ? _pushKeyShown : null;
  const key = shown?.key || 'YOUR_KEY';
  if ($('#pushExamples')) $('#pushExamples').textContent = [
    `GET  ${base}?key=${key}&artist=Artist&title=Title&type=Music&duration=246`,
    `POST ${base}   X-API-Key: ${key}`,
    `     {"artist":"Artist","title":"Title","cover":"http://playout-pc/cover.jpg","type":"Music","duration":246}`,
    `POST ${base}/cover   X-API-Key: ${key}   body = the JPEG / PNG / WebP picture (after the item)`,
    `Optional: "dls" = text sent as it is (artist / title then only place the DL+ tags).`,
  ].join('\n');
  if ($('#btnPushSvcKey')) $('#btnPushSvcKey').disabled = !editingId;
  if (!editingId && $('#pushSvcKeyStatus')) $('#pushSvcKeyStatus').textContent = 'Save the station first, then create its key';
  // key just created for this station: shown again when its dialog is reopened (the status line is shared)
  if (editingId && _pushKeyShown?.scope === editingId && $('#pushSvcKeyStatus')) {
    $('#pushSvcKeyStatus').textContent = `New key of this station (shown once, copy it now): ${_pushKeyShown.key}`;
    $('#btnPushSvcKey').textContent = 'New key for this station';
  }
  api(`/api/metadata/push-key${editingId ? `?service=${encodeURIComponent(editingId)}` : ''}`).then((r) => {
    if (_pushKeyShown?.scope !== '*') {
      if ($('#pushKeyStatus')) $('#pushKeyStatus').textContent = r.configured ? `Key for all stations set (${r.hint})` : 'Optional: one key accepted by every station';
      if ($('#btnPushKey')) $('#btnPushKey').textContent = r.configured ? 'New key for all stations' : 'Create key for all stations';
    }
    if (r.service && _pushKeyShown?.scope !== editingId) {
      if ($('#pushSvcKeyStatus')) $('#pushSvcKeyStatus').textContent = r.service.configured ? `Key of this station set (${r.service.hint}) — create a new one if it was lost` : 'No key for this station yet: create one';
      if ($('#btnPushSvcKey')) $('#btnPushSvcKey').textContent = r.service.configured ? 'New key for this station' : 'Create key for this station';
    }
  }).catch(() => {});
}
$('#btnPushSvcKey')?.addEventListener('click', async () => {
  if (!editingId) return;
  const id = editingId;
  const q = `?service=${encodeURIComponent(id)}`;
  const st = await api(`/api/metadata/push-key${q}`).catch(() => ({}));
  if (st.service?.configured && !confirm('A new key replaces the key of this station: its playout will be refused until it gets the new key. The other stations are not affected. Continue?')) return;
  try {
    const r = await api('/api/metadata/push-key', { method: 'POST', body: JSON.stringify({ service: id }) });
    _pushKeyShown = { scope: id, key: r.key };
    $('#pushSvcKeyStatus').textContent = `New key of this station (shown once, copy it now): ${r.key}`;
    $('#btnPushSvcKey').textContent = 'New key for this station';
    updatePushPanel();
  } catch (err) { $('#pushSvcKeyStatus').textContent = err.message || String(err); }
});
$('#btnPushKey')?.addEventListener('click', async () => {
  const st = await api('/api/metadata/push-key').catch(() => ({}));
  if (st.configured && !confirm('A new key for all stations replaces the current one: every playout using it will be refused until it gets the new key (station keys are not affected). Continue?')) return;
  try {
    const r = await api('/api/metadata/push-key', { method: 'POST' });
    _pushKeyShown = { scope: '*', key: r.key };
    $('#pushKeyStatus').textContent = `New key for all stations (shown once, copy it now): ${r.key}`;
    $('#btnPushKey').textContent = 'New key for all stations';
    updatePushPanel();
  } catch (err) { $('#pushKeyStatus').textContent = err.message || String(err); }
});
$('#metaModeSeg')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  const sel = $('#f_meta_mode');
  if (!b || !sel || sel.disabled) return;
  // 'None' = no DLS (defaultDlsAllowed false); leaving it sends the text again
  if (b.dataset.mode === 'OFF') $('#f_json_default_dls').value = 'no';
  else if (sel.value === 'OFF' || b.dataset.mode === 'NONE') $('#f_json_default_dls').value = 'yes';
  sel.value = b.dataset.mode;
  sel.dispatchEvent(new Event('change'));
});

// ── Metadata tab: foldable blocks. Default: only 'Titles source' open; the viewer's choice is kept
// in this browser. A folded block shows a one-line summary in its title. ──
const META_FOLD_DEFAULT = { source: false, text: true, logo: true, advanced: true, failover: true, coding: false, autoupd: true };   // true = folded
function metaFoldState() {
  try { return { ...META_FOLD_DEFAULT, ...JSON.parse(localStorage.getItem('dabcast.metaFold') || '{}') }; } catch { return { ...META_FOLD_DEFAULT }; }
}
function updateMetaSummaries() {
  const modeBtn = document.querySelector('#metaModeSeg button.active');
  if ($('#metaSumSource')) $('#metaSumSource').textContent = modeBtn ? modeBtn.textContent : '';
  const txt = ($('#f_default_dls')?.value || '').trim();
  if ($('#metaSumText')) $('#metaSumText').textContent = `${txt ? `“${txt}”` : 'no text'} · DL+ ${$('#f_dlplus_enabled')?.value === 'no' ? 'off' : 'on'}`;
  const size = ($('#slsSize')?.textContent || '').split(' / ')[0];
  const every = $('#f_json_logoevery')?.value;
  const metaMode = ($('#f_meta_mode')?.value || '').toUpperCase();
  const json = metaMode === 'JSON' || metaMode === 'PUSH' || (metaMode === 'STREAM' && $('#f_cover_lookup')?.value === 'web');   // covers on air
  const eep = (editingId && STATE?.preset?.services?.find((x) => x.id === editingId)?.dab?.eepMode) || 'A';
  if ($('#metaSumCoding')) $('#metaSumCoding').textContent = [`${$('#f_bitrate')?.value || '—'} kbps`,
    srcIsDirect() ? '' : ($('#f_codec')?.selectedOptions?.[0]?.textContent || '').replace(/\s*\(.*\)\s*$/, ''), `EEP-${$('#f_prot')?.value || '—'}${eep}`,
    srcIsDirect() ? `${$('#f_cu')?.value || '—'} CU` : `PAD ${$('#f_padsize')?.value || '—'}`].filter(Boolean).join(' · ');
  const ret = Number($('#f_return')?.value || 0);
  if ($('#metaSumFail')) $('#metaSumFail').textContent = $('#f_switch')?.value === '0' ? 'no automatic switch'
    : `switch to backup · ${ret > 0 ? `back to main after ${ret} s` : 'no automatic return'}`;
  const dropSec = Number($('#f_dropbuf')?.value || 0);
  if ($('#metaSumAdv')) $('#metaSumAdv').textContent = `ZMQ ${$('#f_zbuf')?.value || '—'} / ${$('#f_zpre')?.value || '—'} · encoder ${$('#f_encbuf')?.value || '—'} ms${dropSec > 0 ? ` · anti-dropout ${dropSec} s` : ''}`;
  if ($('#metaSumLogo')) $('#metaSumLogo').textContent = [size ? `logo ${size}` : ($('#f_sls_url')?.value || '').trim() ? 'logo from Picture URL' : 'no logo', json ? (Number(every) > 0 ? `logo every ${every} s` : 'cover only') : ''].filter(Boolean).join(' · ');
}
function applyMetaFold() {
  const st = metaFoldState();
  document.querySelectorAll('.meta-card[data-fold]').forEach((card) => {
    const locked = card.dataset.fold === 'coding' && srcIsDirect();   // ZMQ / EDI direct: nothing to set there, stays folded
    const folded = locked || Boolean(st[card.dataset.fold]);
    card.classList.toggle('fold-locked', locked);
    card.classList.toggle('folded', folded);
    card.querySelector('.meta-card-title')?.setAttribute('aria-expanded', folded ? 'false' : 'true');
  });
  updateMetaSummaries();
}
function toggleMetaFold(card) {
  if (card.classList.contains('fold-locked')) return;
  const st = metaFoldState();
  st[card.dataset.fold] = !card.classList.contains('folded');
  try { localStorage.setItem('dabcast.metaFold', JSON.stringify(st)); } catch { /* ignore */ }
  applyMetaFold();
  if (card.closest('#dlgService')) equalizeSvcTabs();
}
document.querySelectorAll('.meta-card[data-fold] > .meta-card-title').forEach((t) => {
  t.addEventListener('click', () => toggleMetaFold(t.parentElement));
  t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleMetaFold(t.parentElement); } });
});
['f_default_dls', 'f_dlplus_enabled', 'f_json_logoevery', 'f_meta_mode', 'f_sls_url'].forEach((id) => document.getElementById(id)?.addEventListener('input', updateMetaSummaries));
['f_dlplus_enabled', 'f_meta_mode'].forEach((id) => document.getElementById(id)?.addEventListener('change', updateMetaSummaries));
// 'Buffer / prebuffer' menu: usual pairs (prebuffer = half); any other pair = Custom, with the two fields
function syncBufSel() {
  const sel = $('#f_bufsel'), v = `${$('#f_zbuf').value}/${$('#f_zpre').value}`;
  sel.value = [...sel.options].some((o) => o.value === v) ? v : 'custom';
  showBufCustom();
}
function showBufCustom() {
  document.querySelectorAll('[data-buf-custom]').forEach((l) => { l.hidden = $('#f_bufsel').value !== 'custom'; });
}
$('#f_bufsel')?.addEventListener('input', (e) => {
  if (e.target.value !== 'custom') [$('#f_zbuf').value, $('#f_zpre').value] = e.target.value.split('/');
  showBufCustom();
  updateMetaSummaries();
});
['f_zbuf', 'f_zpre', 'f_encbuf', 'f_dropbuf'].forEach((id) => document.getElementById(id)?.addEventListener('input', updateMetaSummaries));
document.getElementById('f_dropbuf')?.addEventListener('input', syncDriftWithBuffer);

// ── Anti-dropout buffer (input.dropoutBufferSec): live level in the service dialog, test drops ON AIR ──
function dropoutText(d) {
  if (!d) return '';
  const st = d.state === 'playing' ? `${d.levelSec} / ${d.targetSec} s` : d.state === 'waiting' ? `filling ${d.levelSec} / ${d.targetSec} s` : d.state === 'dry' ? 'empty' : d.state;
  const speed = d.speedPct ? ` · ${d.speedPct > 0 ? '+' : ''}${d.speedPct} % speed` : '';
  const gap = d.lastGap ? ` · last drop ${d.lastGap.sec} s at ${new Date(d.lastGap.atMs).toLocaleTimeString()}${d.lastGap.covered ? '' : ' (not covered)'}` : '';
  return `${st}${speed}${d.inputOk ? '' : ' · stream down'} · ${d.reconnects || 0} reconnection(s)${gap}`;
}
function dropoutWarn(d) { return Boolean(d && (d.state === 'dry' || !d.inputOk || (d.state === 'playing' && d.levelSec < d.targetSec / 2))); }
function renderDropoutLive() {
  const el = $('#dropoutLive');
  if (!el || !dlg?.open) return;
  const svc = editingId ? STATE?.preset?.services?.find((x) => x.id === editingId) : null;
  const d = STATE?.muxRunning ? svc?.runtime?.dropout : null;
  const saved = svc?.input?.dropoutBufferSec || 0;
  $('#dropoutTest').hidden = !d;
  if (d) { el.className = dropoutWarn(d) ? 'dropout-warn' : 'dropout-ok'; el.textContent = `On air: ${dropoutText(d)}`; return; }
  el.className = 'muted';
  el.textContent = saved > 0 && STATE?.muxRunning && svc?.enabled !== false
    ? 'Not running for the stream on air (web streams only).'
    : 'Web streams only (HTTP / HLS). 15 s covers most network drops; the audio is delayed by as much.';
}
document.querySelectorAll('[data-dropout-test]').forEach((b) => b.addEventListener('click', async () => {
  if (!editingId) return;
  const kind = b.dataset.dropoutTest;
  try {
    await api(`/api/services/${encodeURIComponent(editingId)}/dropout-test`, { method: 'POST', body: JSON.stringify({ kind, seconds: Number(b.dataset.sec) || 0 }) });
    showToast(kind === 'drop' ? 'Connection to the stream cut: listen, then see the Log' : `${b.dataset.sec} s of the stream dropped: listen, then see the Log`, 'success');
  } catch (e) { showToast(e.message); }
}));

// ── Metadata tab: what is on air now for the edited service (refreshed with /api/state) ──
const _liveSlideSizes = new Map();
// DL+ artist / title as sent: tags placed in a free DLS text (rt.dlplusTags, JSON 'DLS text key'),
// else the "Artist - Title" split of the DLS. null = no DL+ sent.
function dlplusParts(rt, dls) {
  if (!rt?.dlplusActive) return null;
  if (rt.dlplusTags) return rt.dlplusTags;
  const i = dls.indexOf(' - ');
  return i >= 0 ? { artist: dls.slice(0, i), title: dls.slice(i + 3) } : null;
}

function renderMetaLive() {
  if (!dlg?.open || !$('#metaLive')) return;
  const svc = editingId ? STATE?.preset?.services?.find((x) => x.id === editingId) : null;
  const img = $('#metaLiveImg'), imgTxt = $('#metaLiveImgTxt'), slideEl = $('#metaLiveSlide');
  const dlsEl = $('#metaLiveDls'), dlpEl = $('#metaLiveDlplus'), stEl = $('#metaLiveStatus'), dot = $('#metaLiveDot');
  const setImg = (src, txt) => {
    if (src) { if (img.getAttribute('src') !== src) img.src = src; img.style.display = 'block'; imgTxt.textContent = ''; }
    else { img.removeAttribute('src'); img.style.display = 'none'; imgTxt.textContent = txt; }
  };
  const blank = (txt) => { setImg('', txt); slideEl.textContent = ''; dlsEl.textContent = '—'; dlpEl.innerHTML = ''; stEl.textContent = ''; dot.className = 'meta-live-dot'; };
  if (!svc) return blank('Save the service first');
  if (!STATE.muxRunning) return blank('Off air — press Start to see what is sent');
  if (svc.enabled === false) return blank('Service OFF (not in the multiplex)');
  if (['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase())) return blank('Sent by the remote encoder (not visible here)');
  const rt = svc.runtime || {};
  // slide: the one shown by the services table (it follows runtime.airSlides)
  const thumb = svcTableBody.querySelector(`tr[data-service-id="${CSS.escape(svc.id)}"] img.sls-thumb`);
  const src = thumb && thumb.style.display !== 'none' && thumb.src ? thumb.src : '';
  setImg(src, 'No slide');
  if (src) {
    const u = new URL(src, location.href);
    const name = decodeURIComponent(u.pathname.split('/').pop());
    const key = `${u.pathname}|${u.searchParams.get('v') || ''}`;
    const show = (n) => {
      const kind = name === 'cover.jpg' ? 'track cover' : 'station logo';
      if (!Number.isFinite(n)) { slideEl.textContent = `${name} · ${kind}`; return; }
      const { text, over } = slideSizeLabel(n);
      slideEl.textContent = `${name} · ${kind} · ${text}`;
      slideEl.className = `meta-live-slide${over ? ' over' : ''}`;
    };
    if (_liveSlideSizes.has(key)) show(_liveSlideSizes.get(key));
    else {
      _liveSlideSizes.set(key, NaN);
      show(NaN);
      fetch(u.pathname, { method: 'HEAD', cache: 'no-store' }).then((r) => { _liveSlideSizes.set(key, Number(r.headers.get('content-length'))); renderMetaLive(); }).catch(() => {});
    }
  } else slideEl.textContent = '';
  // DLS and DL+
  const dls = rt.currentDls || '';
  dlsEl.textContent = dls || (window.DABCAST_I18N?.t('(empty)') ?? '(empty)');   // user text: not translated by the page
  const dp = dlplusParts(rt, dls);
  if (dp) {
    dlpEl.innerHTML = `<div class="meta-live-dlp-on"><span class="pl-tag" title="DL+ active: artist and title tags sent with the DLS">DL+</span></div>${dp.artist ? `<div><span class="tag">ARTIST</span>${esc(dp.artist)}</div>` : ''}${dp.title ? `<div><span class="tag">TITLE</span>${esc(dp.title)}</div>` : ''}`;
  } else dlpEl.innerHTML = dls ? '<div class="muted">DL+: not sent (no artist / title found)</div>' : '';
  // last update
  const ms = rt.metaStatus;
  const ago = (t) => { const sec = Math.max(0, Math.round((Date.now() - t) / 1000)); return sec < 60 ? `${sec} s ago` : `${Math.round(sec / 60)} min ago`; };
  if (ms) {
    stEl.textContent = `${ms.ok ? '✓' : '⚠'} ${ms.msg} · updated ${ago(ms.at)}`;
    stEl.className = `meta-live-status${ms.ok ? '' : ' err'}`;
    dot.className = `meta-live-dot ${ms.ok ? 'ok' : 'warn'}`;
  } else {
    stEl.textContent = 'Waiting for the first update…';
    stEl.className = 'meta-live-status';
    dot.className = 'meta-live-dot';
  }
}

async function saveMuxSettings() {
  const errors = [];
  const ediFec = Number($('#m_edi_fec').value);
  const ediTistOffsetSec = Number($('#m_edi_tist_offset').value);
  const ensId = normalizeHex($('#m_ens_id').value, 4);
  const ecc = $('#m_ecc').value.toUpperCase();
  if (!ensId) errors.push('Ensemble ID must be 4 hexadecimal characters (ex: F401).');
  const muxLabel = $('#m_label').value.trim();
  const muxShort = $('#m_short').value.trim();
  if (muxShort.length > 8) errors.push('Shortlabel must contain at most 8 characters.');
  if (muxLabel.length > 16) errors.push('Label must contain at most 16 characters.');
  if (muxShort && muxLabel && shortLabelMismatch(muxShort, muxLabel)) {
    errors.push('Label must contain all characters from Shortlabel.');
  }
  if ($('#m_edi_pft').checked && (!Number.isInteger(ediFec) || ediFec < 0 || ediFec > 5)) {
    errors.push('EDI FEC must be an integer between 0 and 5.');
  }
  if (!Number.isFinite(ediTistOffsetSec) || ediTistOffsetSec < 0 || ediTistOffsetSec > 60) {
    errors.push('EDI TIST offset must be between 0 and 60 seconds.');
  }
  const network = $('#m_txmode').value === 'NETWORK';
  if (network) {   // first checks here; the server checks everything (ports in use…) before saving
    if (!NET_OUTPUTS.some((o) => o.enabled)) errors.push('Network outputs: at least one output must be ON.');
    for (const o of NET_OUTPUTS) {
      if (o.type === 'edi-udp' && !/^\d{1,3}(\.\d{1,3}){3}$/.test(String(o.destination || '').trim())) errors.push(`"${o.name}": enter the transmitter IP address.`);
      if (o.type === 'edi-srt' && o.passphrase && !/^[A-Za-z0-9._~!*+=:\/@-]{10,79}$/.test(String(o.passphrase))) errors.push(`"${o.name}": the SRT passphrase must be 10-79 characters (letters, digits and . _ - ~ ! * + = : / @), or empty.`);
    }
    const tist = Number($('#m_net_tist').value);
    if (!Number.isFinite(tist) || tist < 0 || tist > 60) errors.push('TIST offset must be between 0 and 60 seconds.');
  }
  if (errors.length) {
    showMuxError(errors.join(' '));
    return false;
  }
  const patch = {
    autoStart: $('#m_autostart').checked,
    ensemble: {
      idHex: `0x${ensId}`,
      eccHex: `0x${ecc}`,
      label: $('#m_label').value.trim(),
      shortlabel: $('#m_short').value.trim(),
    },
    dabmux: {
      txMode: $('#m_txmode').value,
      managementPort: Number($('#m_mgmt').value),
      telnetPort: Number($('#m_telnet').value),
      ediTcpListenPort: Number($('#m_edi_port').value),
      ediPftEnabled: $('#m_edi_pft').checked,
      ediFec,
      ediTistOffsetSec,
      ...(network ? {
        outputs: netCollect(),
        ediOptions: { pft: $('#m_net_pft').checked, fec: Number($('#m_net_fec').value) },
        // hidden (no output reads timestamps) = 0: never an offset the user cannot see
        tistOffsetSec: NET_OUTPUTS.some((o) => o.type === 'edi-udp' || o.type === 'edi-tcp' || (o.type === 'zmq' && o.allowMetadata)) ? (Number($('#m_net_tist').value) || 0) : 0,
      } : {}),
      easyDabOutput: {
        ip: $('#m_easydab_ip').value.trim(),
        port: Number($('#m_easydab_port').value)
      },
      hackrf: {
        dabBlock: $('#m_hackrf_block')?.value || '7A',
        maxFramesQueued: Number($('#m_hackrf_maxframes')?.value || 580),
        gainmode: Number($('#m_hackrf_gainmode')?.value ?? 2),
        digitalGain: Number($('#m_hackrf_diggain')?.value ?? 1),
        rate: Number($('#m_hackrf_rate')?.value || 4096000),
        txGain: Number($('#m_hackrf_txgain')?.value ?? 47)
      }
    }
  };
  if (!muxDlgFieldsChanged()) {
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) });
    await refresh();
    return;
  }
  // check the outputs first: a refused setting must not cost a stop / start
  try {
    await api('/api/settings?check=1', { method: 'PATCH', body: JSON.stringify(patch) });
  } catch (err) {
    showMuxError(err.message || String(err));
    return false;
  }
  if (!confirm('These changes require restarting the multiplex.\nALL services go off air for a few seconds.\n\nApply and restart now?')) return false;
  // Stop first (with the current ports / TX mode), save, then start with the new settings
  await api('/api/mux/stop', { method: 'POST', body: '{}' });
  let saveErr = null;
  try {
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) });
  } catch (err) { saveErr = err; }
  if (!saveErr) dlgMux.close();
  try {
    await api('/api/mux/start', { method: 'POST', body: '{}' });
  } catch (err) {
    await refresh();
    throw new Error(`Multiplex restart FAILED — press Start: ${err.message || err}${saveErr ? ` (changes not saved: ${saveErr.message})` : ''}`);
  }
  await refresh();
  if (saveErr) throw new Error(`Changes not saved, multiplex restarted with the previous settings: ${saveErr.message || saveErr}`);
}

// ── Web player: one service of the mux, decoded server-side (dablin → ffmpeg MP3) ──
// Metadata shown = what DABcast sends (runtime state); ZMQ/EDI direct inputs carry their own.
const dlgPlayer = $('#dlgPlayer');
const PL_DB_FLOOR = -60;
const PL = { svcId: null, bufTimer: 0, key: '', useServer: false, lvTimer: 0, lv: [], lvSince: 0, lastDbs: null, flatSince: 0, audio: null, ctx: null, gain: null, an: [], buf: null, raf: 0, playing: false, peaks: [{ v: -99, hold: -99, at: 0 }, { v: -99, hold: -99, at: 0 }] };
// station chosen in the player / mini player, kept across page reloads (this browser only)
try { PL.svcId = localStorage.getItem('dabcast.playerStation') || null; } catch { /* storage blocked */ }
const plRemember = () => { try { if (PL.svcId) localStorage.setItem('dabcast.playerStation', PL.svcId); } catch { /* storage blocked */ } };
// playing when the page was left (reload): plays again at load (plAutoResume). Browsers often refuse sound
// without a click (autoplay policy): then the first click anywhere on the page starts it (plResumeRefused).
const plSetResume = (on) => { try { if (on) localStorage.setItem('dabcast.playerPlaying', '1'); else localStorage.removeItem('dabcast.playerPlaying'); } catch { /* storage blocked */ } };
let plResumeTried = false;
function plAutoResume() {
  if (plResumeTried || !STATE) return;
  plResumeTried = true;   // first state only
  let want = false;
  try { want = localStorage.getItem('dabcast.playerPlaying') === '1'; } catch { /* storage blocked */ }
  if (!want || !STATE.muxRunning || PL.playing || !plServices().some((s) => s.id === PL.svcId)) return;
  plPlay(PL.svcId);
  PL.autoResume = true;
}
function plResumeRefused() {
  const id = PL.svcId;
  plStop();
  plSetResume(true);
  showToast('Player: click anywhere on the page to resume listening (the browser blocks sound until a click)', 'info');
  const go = (e) => {
    document.removeEventListener('pointerdown', go, true);
    if (PL.playing || e.target.closest?.('#miniPlayer, #dlgPlayer')) return;   // its own buttons decide
    plPlay(id);
  };
  document.addEventListener('pointerdown', go, true);
}
const plDirect = (svc) => ['ZMQ', 'EDI'].includes(String(svc?.input?.mode || '').toUpperCase());
function plStatus(msg, err = false) {
  const el = $('#plStatus');
  if (el) { el.textContent = msg; el.classList.toggle('err', err); }
}
function plServices() {
  return [...(STATE?.preset?.services || [])].filter((s) => s.enabled !== false)
    .sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0));
}
// Bitrate split shown in the player: the PAD (DLS + slides) is taken from the audio bitrate
// (same estimate as the PAD help of the service form). Direct inputs: set by the external encoder.
function plBitrateSplit(svc) {
  const bitrate = Number(svc.dab?.bitrateKbps) || 0;
  const pad = svc.dab?.padSize ?? 58;
  if (!bitrate || !padSizeValid(pad)) return '';
  if (pad === 0) return ' (all audio, no PAD)';
  const padKbps = padSlideEstimate(pad, bitrate, svc.audio?.codec || '', Number(svc.audio?.sampleRateHz) || 48000, 40).bps * 8 / 1000;
  return ` (audio ≈ ${Math.max(0, bitrate - padKbps).toFixed(1)} · PAD ≈ ${padKbps.toFixed(1)})`;
}
function renderPlayer() {
  if (!dlgPlayer?.open || !STATE) return;
  const list = plServices();
  if (!list.some((s) => s.id === PL.svcId)) PL.svcId = list[0]?.id || null;
  const listHtml = list.map((s) => `<button type="button" data-pl="${esc(s.id)}" class="${s.id === PL.svcId ? 'active' : ''}">${esc(s.identity?.ps8 || s.id)}${s.id === PL.svcId && PL.playing ? '<span class="pl-live">▶</span>' : ''}</button>`).join('')
    || '<span class="lv-note">No service on air</span>';
  const box = $('#plList');
  if (box._last !== listHtml) { box.innerHTML = listHtml; box._last = listHtml; }
  // phones: the station list folds under one line (current station); a choice folds it again
  const cur = list.find((s) => s.id === PL.svcId);
  $('#plListToggle').textContent = `${PL.listOpen ? '▾' : '▸'} Stations (${list.length})${cur ? ` · ${cur.identity?.ps8 || cur.id}` : ''}`;
  $('#plListToggle').setAttribute('aria-expanded', PL.listOpen ? 'true' : 'false');
  dlgPlayer.querySelector('.pl-layout')?.classList.toggle('pl-list-open', Boolean(PL.listOpen));
  const ens = STATE.settings?.ensemble || {};
  $('#plSub').textContent = STATE.muxRunning ? `${ens.label || 'Ensemble'} · decoded from the multiplex output` : 'Multiplex off air';
  const svc = list.find((s) => s.id === PL.svcId);
  if (!svc) { $('#plName').textContent = '—'; return; }
  $('#plName').textContent = svc.identity?.ps16 || svc.identity?.ps8 || svc.id;
  const ptyOpt = $(`#f_pty option[value="${svc.identity?.pty}"]`);
  $('#plInfo').textContent = [`PI ${String(svc.identity?.pi || svc.id).replace(/^0x/i, '').toUpperCase()}`,
    `${svc.dab?.bitrateKbps ?? '?'} kbps${plDirect(svc) ? '' : plBitrateSplit(svc)}`, plDirect(svc) ? [`${svc.input.mode} input`, audioOf(svc)?.codec].filter(Boolean).join(' · ') : (svc.audio?.codec || 'HE-AAC v1'),
    ptyOpt ? ptyOpt.textContent : ''].filter(Boolean).join(' · ');
  // DLS / DL+ (same text as the services table)
  const dm = plDirect(svc) ? directMeta(svc) : null;   // direct input: DLS / DL+ read from the multiplex
  const dls = plDirect(svc) ? (dm?.dls || '') : (svc.runtime?.currentDls || (svc.metadata?.defaultDlsAllowed !== false ? (svc.metadata?.defaultDls || '') : ''));
  let dlp = '';
  const dp = dm ? (dm.artist || dm.title ? { artist: dm.artist, title: dm.title } : null) : dlplusParts(svc.runtime, dls);
  if (dp) dlp = `<span class="pl-tag">DL+</span>${[dp.title ? `<b>${esc(dp.title)}</b>` : '', esc(dp.artist || '')].filter(Boolean).join(' — ')}`;
  const dlpEl = $('#plDlplus');
  if (dlpEl._last !== dlp) { dlpEl.innerHTML = dlp; dlpEl._last = dlp; }
  $('#plDls').textContent = plDirect(svc) && !dls ? 'DLS, DL+ and slides are sent by the remote encoder (no DLS read yet).' : (dls ? `DLS: ${dls}` : 'No DLS text');
  // Slide: the one shown in the services table (rotation + covers), else the logo
  // Slideshow disabled (pad.sls.enabled === false): nothing goes on air, so no slide here either
  const slideshowOff = svc.pad?.sls?.enabled === false;
  const thumb = slideshowOff ? null : svcTableBody.querySelector(`tr[data-service-id="${CSS.escape(svc.id)}"] img.sls-thumb`);
  const src = thumb && thumb.style.display !== 'none' && thumb.src ? thumb.src : '';
  const art = $('#plArt');
  if (src) { if (art.getAttribute('src') !== src) art.src = src; art.style.display = ''; $('#plArtTxt').textContent = ''; }
  else { art.style.display = 'none'; $('#plArtTxt').textContent = slideshowOff ? 'No slideshow' : (svc.identity?.ps8 || ''); }
  plSlideInfo(src);
  art.parentElement.classList.toggle('empty', !src);   // frame = slide size; fixed 4:3 placeholder without slide
  $('#plPlay').textContent = PL.playing ? '■ Stop' : '▶ Play';
  $('#plPlay').disabled = !STATE.muxRunning && !PL.playing;
}
// Station, DLS and slide of a service — same texts as the player window (mini player, lock screen)
function plNowPlaying(svc) {
  const dm = plDirect(svc) ? directMeta(svc) : null;
  const dls = plDirect(svc) ? (dm?.dls || '') : (svc.runtime?.currentDls || (svc.metadata?.defaultDlsAllowed !== false ? (svc.metadata?.defaultDls || '') : ''));
  const dp = dm ? (dm.artist || dm.title ? { artist: dm.artist, title: dm.title } : null) : dlplusParts(svc.runtime, dls);
  const thumb = svc.pad?.sls?.enabled === false ? null : svcTableBody.querySelector(`tr[data-service-id="${CSS.escape(svc.id)}"] img.sls-thumb`);
  const art = thumb && thumb.style.display !== 'none' && thumb.src ? thumb.src : '';
  return { name: svc.identity?.ps16 || svc.identity?.ps8 || svc.id, dls, artist: dp?.artist || '', title: dp?.title || '', art };
}
// Mini player: shown while playing with the player window closed (navigate the interface, the sound
// goes on). Computer: always shown while ON AIR (Services header line), stopped = last / first station
// with ▶. No animation (CPU on a Pi): text and picture only, updated with the page refresh.
const MP_DESKTOP = window.matchMedia('(min-width: 821px)');
const MP_NO_ART = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';   // transparent pixel
function renderMiniPlayer() {
  updateActBar();   // phones: ▶ / ■ of the selected service follows the player
  const el = $('#miniPlayer');
  if (!el) return;
  const list = plServices();
  const playing = PL.playing ? list.find((s) => s.id === PL.svcId) : null;
  const svc = playing || (MP_DESKTOP.matches && STATE?.muxRunning ? (list.find((s) => s.id === PL.svcId) || list[0]) : null);
  const show = Boolean(svc) && !dlgPlayer?.open;
  el.classList.toggle('hidden', !show);
  document.body.classList.toggle('has-miniplayer', show);
  if (playing) plMediaSession(playing);
  if (!show) return;
  const btn = $('#mpStop');
  btn.querySelector('use').setAttribute('href', playing ? '#i-stop' : '#i-play');   // drawn: phones show ⏮ ▶ ⏭ as emojis
  btn.title = playing ? 'Stop the player' : 'Play this station';
  btn.setAttribute('aria-label', btn.title);
  btn.dataset.pl = svc.id;
  const np = plNowPlaying(svc);
  $('#mpName').textContent = np.name;
  $('#mpDls').textContent = np.title ? [np.title, np.artist].filter(Boolean).join(' — ') : (np.dls || STATE?.settings?.ensemble?.label || '');
  const img = $('#mpArt');
  const art = np.art || MP_NO_ART;   // no picture yet: its place stays, the name does not move
  if (img.getAttribute('src') !== art) img.src = art;
}
// ⏮ / ⏭ = previous / next station of the multiplex (same order as the station list), wraps around:
// mini player buttons (computer) and lock screen arrows (Media Session)
function plStep(d) {
  const list = plServices();
  if (!list.length) return;
  const i = Math.max(0, list.findIndex((x) => x.id === PL.svcId));   // none chosen yet = the first (shown by the mini player)
  const id = list[(i + d + list.length) % list.length].id;
  if (PL.playing) plPlay(id); else { PL.svcId = id; plRemember(); renderMiniPlayer(); }   // stopped (computer mini player): choose only
}
// Phone lock screen / notification: station, title, picture, play / stop (Media Session API)
function plMediaSession(svc) {
  const ms = navigator.mediaSession;
  if (!ms || typeof MediaMetadata === 'undefined') return;
  if (!PL.msInit) {
    PL.msInit = true;
    const stop = () => { if (PL.playing) plStop(); };
    for (const [action, fn] of [['play', () => { if (!PL.playing) plPlay(); }], ['pause', stop], ['stop', stop],
      ['previoustrack', () => plStep(-1)], ['nexttrack', () => plStep(1)]]) {
      try { ms.setActionHandler(action, fn); } catch { /* action not supported */ }
    }
  }
  if (!svc) { ms.playbackState = 'none'; PL.msKey = ''; try { ms.metadata = null; } catch { /* ignore */ } return; }
  const np = plNowPlaying(svc);
  const title = np.title || np.dls || np.name;
  const artist = np.title ? (np.artist || np.name) : np.name;
  const key = `${title}|${artist}|${np.art}`;
  ms.playbackState = PL.playing ? 'playing' : 'paused';
  if (key === PL.msKey) return;
  PL.msKey = key;
  try {
    ms.metadata = new MediaMetadata({ title, artist, album: STATE?.settings?.ensemble?.label || 'DABcast',
      artwork: np.art ? [{ src: new URL(np.art, location.href).href }] : [] });
  } catch { /* ignore */ }
}

// Weight of the slide shown, against the ODR limit: odr-padenc's default --max-slide-size is
// 51200 bytes (SlideShow "Simple profile", TS 101 499); above it, odr-padenc recompresses the slide.
const SLS_MAX_BYTES = 51200;
const _slideSizes = new Map();   // slide path + track -> bytes (HEAD request, once per file/track)
const fmtKb = (b) => (b / 1024).toFixed(1);
// "6.3 kB / 50.0 kB max" + over flag, shared by the Player and the service dialog
function slideSizeLabel(bytes) {
  return { text: `${fmtKb(bytes)} kB / ${fmtKb(SLS_MAX_BYTES)} kB max`, over: bytes > SLS_MAX_BYTES };
}
// Service dialog (Metadata tab): weight of the logo file shown under its preview, when it is a
// slide served by DABcast (/api/mot/...); nothing for an external SLS URL preview.
$('#slsImg')?.addEventListener('load', (e) => {
  const el = $('#slsSize');
  if (!el) return;
  const u = new URL(e.target.src, location.href);
  if (u.origin !== location.origin || !u.pathname.startsWith('/api/mot/')) { el.textContent = ''; return; }
  fetch(u.pathname, { method: 'HEAD', cache: 'no-store' }).then((r) => {
    const n = Number(r.headers.get('content-length'));
    if (!r.ok || !Number.isFinite(n)) { el.textContent = ''; return; }
    const { text, over } = slideSizeLabel(n);
    el.textContent = over ? `${text} — too heavy` : text;
    el.className = `sls-size${over ? ' over' : ''}`;
    updateMetaSummaries();
    el.title = 'Recommended maximum = odr-padenc default --max-slide-size (51200 bytes, SlideShow Simple profile). Above it, odr-padenc recompresses the slide.';
  }).catch(() => { el.textContent = ''; });
});
$('#slsImg')?.addEventListener('error', () => { const el = $('#slsSize'); if (el) el.textContent = ''; });
function plSlideInfo(src) {
  const el = $('#plSlideInfo');
  if (!el) return;
  if (!src) { el.textContent = ''; return; }
  const u = new URL(src, location.href);
  const name = decodeURIComponent(u.pathname.split('/').pop());
  const key = `${u.pathname}|${u.searchParams.get('v') || ''}`;   // v = current track: cover.jpg changes with it
  const show = (bytes) => {
    if (!Number.isFinite(bytes)) { el.textContent = ''; return; }
    const over = bytes > SLS_MAX_BYTES;
    el.className = `pl-slide-info${over ? ' over' : ''}`;
    el.textContent = `Slide ${name}: ${fmtKb(bytes)} kB · max ${fmtKb(SLS_MAX_BYTES)} kB (ODR)${over ? ' — too heavy, odr-padenc recompresses it' : ''}`;
    el.title = 'Recommended maximum = odr-padenc default --max-slide-size (51200 bytes, SlideShow Simple profile). Smaller slides reach receivers faster.';
  };
  if (_slideSizes.has(key)) { show(_slideSizes.get(key)); return; }
  _slideSizes.set(key, NaN);   // one request per file
  fetch(u.pathname, { method: 'HEAD', cache: 'no-store' })
    .then((r) => { const n = Number(r.headers.get('content-length')); _slideSizes.set(key, n); if (dlgPlayer.open) renderPlayer(); })
    .catch(() => { _slideSizes.delete(key); });
}
let plFail = () => {};   // set by plEnsureAudio
// Network lost while listening (phone changing cell, Wi-Fi drop): the player stays on (status, meters down),
// asks the server until it answers, then opens the stream again. Not for a multiplex stopped / restarted nor
// a failure the server explains: plFail as before. Cancelled by Play / Stop (PL.lost).
const PL_RETRY_MS = 10 * 60000, PL_STALL_MS = 8000, PL_MAX_TRIES = 5;
async function plLost(fallback) {
  if (!PL.playing || PL.lost) return;
  const me = PL.lost = {};
  const since = Date.now();
  clearInterval(PL.bufTimer); PL.bufTimer = 0;
  PL.audio.pause(); PL.audio.removeAttribute('src'); PL.audio.load();
  plResetMeters();
  plStatus('Connection lost — reconnecting…');
  let info = null;
  for (let n = 0; !info; n++) {
    await new Promise((r) => setTimeout(r, Math.min(5000, 1000 * (n + 1))));
    if (PL.lost !== me) return;
    info = await api(`/api/player/info?k=${encodeURIComponent(PL.key)}`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (PL.lost !== me) return;
    if (!info && Date.now() - since > PL_RETRY_MS) break;
  }
  if (info) await refresh();
  if (PL.lost !== me) return;
  PL.lost = null;
  if (!info || info.lastError || PL.tries >= PL_MAX_TRIES || !STATE?.muxRunning || STATE.muxSinceMs !== PL.muxSince) { plFail(fallback); return; }
  PL.tries++;
  plConnect();
}
// a stream can also die without any event (phone back from a dead zone): sound not moving for PL_STALL_MS
setInterval(() => {
  if (!PL.playing || PL.lost || PL.bufTimer || PL.audio.paused) { PL.movedAt = 0; return; }
  const t = PL.audio.currentTime;
  if (!PL.movedAt || t !== PL.lastT) { PL.lastT = t; PL.movedAt = Date.now(); } else if (Date.now() - PL.movedAt > PL_STALL_MS) plLost('Stream unavailable');
}, 2000);
function plEnsureAudio() {
  if (PL.audio) return;
  PL.audio = new Audio();
  PL.audio.preload = 'auto';
  PL.audio.addEventListener('playing', () => { PL.heard = true; PL.tries = 0; plStatus('Playing'); });
  // buffer ran dry: refill a full cushion instead of restarting on a few ms (repeated micro-cuts)
  PL.audio.addEventListener('waiting', () => { if (PL.playing && !PL.bufTimer) plPrebuffer(); });
  // stream failed or ended: show the reason recorded by the server for this listener (also in the logs)
  plFail = async (fallback) => {
    if (!PL.playing) return;
    const key = PL.key;
    const since = PL.muxSince;
    plStop();
    // refused because every listening place is taken: said at once (the wait below is for a multiplex restart)
    const busy = await api('/api/player/info').then((i) => i.listeners >= i.maxListeners && i.maxListeners).catch(() => 0);
    if (PL.playing || PL.key !== key) return;
    if (busy && STATE?.muxRunning && STATE.muxSinceMs === since) {
      const why = `Player already in use on another device or tab (max ${busy} listeners): stop it there first`;
      plStatus(why, true);
      if (!dlgPlayer.open) showToast(why, 'error');
      return;
    }
    // multiplex stopped or restarted (Stop / Start, change that restarts it): the stream ending is expected,
    // not a player failure — no red message. Waits for the next state polls (up to 6 s) to see it.
    plStatus('Stream interrupted…');
    for (let i = 0; i < 12 && STATE?.muxRunning && STATE.muxSinceMs === since; i++) await new Promise((r) => setTimeout(r, 500));
    if (PL.playing || PL.key !== key) return;   // listening again meanwhile
    if (!STATE?.muxRunning || STATE.muxSinceMs !== since) {
      plStatus(STATE?.muxRunning ? 'Multiplex restarted — press Play to listen again' : 'Multiplex off air');
      return;
    }
    let why = fallback;
    try {
      const info = await api(`/api/player/info?k=${encodeURIComponent(key)}`);
      if (info.missing?.length) why = `Not installed on the server: ${info.missing.join(', ')} (sudo apt install ${info.missing.join(' ')})`;
      else if (!info.supported) why = `Player not available in ${info.txMode} mode`;
      else if (!STATE?.muxRunning) why = 'Multiplex off air';
      else if (info.lastError) why = `Stream failed: ${info.lastError} (details in Logs)`;
      else if (info.listeners >= info.maxListeners) why = `Player busy (max ${info.maxListeners} listeners)`;
    } catch { /* keep the fallback message */ }
    plStatus(why, true);
    if (!dlgPlayer.open) showToast(`Player stopped: ${why}`, 'error');
  };
  // sound already heard: network drop first supposed (plLost), it ends in plFail when the server gives a reason
  const onFail = (fallback) => { if (PL.heard || PL.tries) plLost(fallback); else plFail(fallback); };
  PL.audio.addEventListener('ended', () => onFail('Stream ended (multiplex stopped or restarted)'));
  PL.audio.addEventListener('error', () => onFail('Stream unavailable'));
  try {
    // 'playback': larger audio output buffer — the default ('interactive', ~10 ms) crackles when the
    // PC is busy (Chrome on a loaded machine); latency does not matter for listening to the multiplex
    PL.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
    const src = PL.ctx.createMediaElementSource(PL.audio);
    const split = PL.ctx.createChannelSplitter(2);
    PL.an = [PL.ctx.createAnalyser(), PL.ctx.createAnalyser()];
    PL.an.forEach((a, i) => { a.fftSize = 2048; split.connect(a, i); });
    PL.buf = new Float32Array(2048);
    PL.gain = PL.ctx.createGain();
    src.connect(split);
    src.connect(PL.gain).connect(PL.ctx.destination);   // meters read the signal before the volume
  } catch { PL.ctx = null; }   // no Web Audio: sound still plays, without meters
  plSetVolume();
}
// The stream arrives exactly in real time, so the browser's cushion never grows by itself:
// start (or resume) only once PL_PREBUFFER_S seconds are buffered ahead, to absorb network jitter.
const PL_PREBUFFER_S = 2;   // Chrome stops downloading a paused stream at ~2.3 s ahead
function plAhead() {
  const b = PL.audio.buffered;
  return b.length ? b.end(b.length - 1) - PL.audio.currentTime : 0;
}
function plPrebuffer() {
  clearInterval(PL.bufTimer);
  const started = Date.now();
  let best = 0, bestAt = started;   // last time data arrived
  const stallMs = PL.heard ? PL_STALL_MS : PL.tries ? 20000 : Infinity;   // new stream: the decoder needs a few seconds; first Play: the server decides
  PL.audio.pause();
  PL.bufTimer = setInterval(() => {
    if (!PL.playing) { clearInterval(PL.bufTimer); PL.bufTimer = 0; return; }
    const ahead = plAhead();
    if (ahead > best + 0.05) { best = ahead; bestAt = Date.now(); } else if (ahead < PL_PREBUFFER_S && Date.now() - bestAt > stallMs) { plLost('Stream unavailable'); return; }
    if (ahead >= PL_PREBUFFER_S || (Date.now() - started > 8000 && ahead > 0.5)) {
      clearInterval(PL.bufTimer); PL.bufTimer = 0;
      PL.audio.play().then(() => {
        // reload resume: Web Audio still suspended = the browser refused the sound (silent play)
        if (PL.autoResume && PL.ctx?.state === 'suspended') plResumeRefused();
        PL.autoResume = false;
      }).catch((err) => {
        if (PL.autoResume && err?.name === 'NotAllowedError') { PL.autoResume = false; plResumeRefused(); return; }
        if (PL.playing && PL.tries && err?.name === 'NotAllowedError') { plResumeRefused(); return; }
        if (PL.playing && err?.name === 'NotAllowedError') plStatus('Press Play to start', true);
      });
    } else {
      plStatus(ahead > 0.05 ? `Buffering… ${ahead.toFixed(1)} / ${PL_PREBUFFER_S} s` : 'Connecting… (the decoder needs a few seconds)');
    }
  }, 250);
}
function plSetVolume() {
  const v = Number($('#plVol')?.value ?? 0.8);
  if (PL.gain) PL.gain.gain.value = v; else if (PL.audio) PL.audio.volume = v;
}
// Meter source: the browser's own analyser (Web Audio) when it works, else the levels measured by
// the server on the same stream (iOS Safari does not route a live stream through Web Audio: the
// analyser only sees zeros). Server levels are stamped on the stream timeline → shown in sync with
// audio.currentTime, despite the buffering delay.
function plUseServerMeter() {
  if (PL.useServer && PL.lvTimer) return;
  PL.useServer = true;
  clearInterval(PL.lvTimer);
  PL.lvTimer = setInterval(async () => {
    if (!PL.playing || !PL.key || !dlgPlayer.open) return;
    try {
      const { levels } = await api(`/api/player/levels?k=${PL.key}&since=${PL.lvSince}`);
      if (!levels?.length) return;
      PL.lvSince = levels[levels.length - 1][0];
      PL.lv.push(...levels);
      const t = PL.audio?.currentTime || 0;
      while (PL.lv.length && PL.lv[0][0] < t - 1) PL.lv.shift();
    } catch { /* stream not started yet or gone */ }
  }, 400);
}
function plLocalDbs() {
  return PL.an.map((a) => {
    a.getFloatTimeDomainData(PL.buf);
    let m = 0;
    for (let k = 0; k < PL.buf.length; k++) { const x = Math.abs(PL.buf[k]); if (x > m) m = x; }
    return m > 0 ? Math.max(PL_DB_FLOOR - 1, 20 * Math.log10(m)) : PL_DB_FLOOR - 1;
  });
}
function plServerDbs() {
  const t = PL.audio.currentTime;
  let l = -99, r = -99, found = false;
  while (PL.lv.length && PL.lv[0][0] <= t + 0.02) {
    const [, a, b] = PL.lv.shift();
    l = Math.max(l, a); r = Math.max(r, b); found = true;
  }
  return found ? [Math.max(PL_DB_FLOOR - 1, l), Math.max(PL_DB_FLOOR - 1, r)] : null;
}
// Player meter: LED segments in a canvas (as the services table), -60…0 dBFS, 3 zones as broadcast peak meters:
// blue below -20, yellow to -3, red above (the -3 dBFS margin of the Levels page); peak hold = one lit segment. Drawn only when
// a segment changes: style / text changes at every frame made the page lay out and repaint ~60 times a second.
const PL_VU = { L: { key: '' }, R: { key: '' } };
function plVuDraw(ch, pct, peakPct) {
  const cv = $(`#plVuCv${ch}`);
  const st = PL_VU[ch];
  if (!cv) return;
  const w = cv.clientWidth, h = cv.clientHeight, dpr = window.devicePixelRatio || 1;
  // window closed / minimised (stop from the mini player): no size, nothing drawn — kept for when it shows
  // again (plVuObserver), else the canvas kept its last picture (full bar with the player stopped)
  if (!w || !h) { st.want = [pct, peakPct]; st.key = ''; return; }
  st.want = null;
  if (st.w !== w || st.h !== h || st.dpr !== dpr) { st.w = w; st.h = h; st.dpr = dpr; [cv.width, cv.height] = ledSize(cv, dpr); st.key = ''; }
  const { pitch, lit: segW } = ledPitch(5, dpr), total = Math.max(1, Math.floor((cv.width + pitch - segW) / pitch));
  const n = Math.ceil((pct / 100) * total - 0.01);
  const pk = peakPct < 0 ? -1 : Math.max(0, Math.ceil((peakPct / 100) * total - 0.01) - 1);
  const key = `${n}|${pk}|${total}`;
  if (key === st.key) return;
  st.key = key;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  for (let i = 0; i < total; i++) {
    const db = PL_DB_FLOOR * (1 - (i + 0.5) / total);   // centre of the segment, dBFS
    const lit = i < n || i === pk;
    ctx.fillStyle = !lit ? METER_COLORS.off : db < -20 ? METER_COLORS.blue : db < -3 ? METER_COLORS.yellow : METER_COLORS.red;
    ctx.fillRect(i * pitch, 0, segW, cv.height);
  }
}
const plVuObserver = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
  for (const e of entries) {
    const ch = e.target.id === 'plVuCvR' ? 'R' : 'L';
    if (e.contentRect.width <= 0) continue;
    if (PL_VU[ch].want) plVuDraw(ch, ...PL_VU[ch].want);
    else if (!PL.playing) plVuDraw(ch, 0, -1);   // player stopped, never played: the unlit segments
  }
}) : null;
['L', 'R'].forEach((ch) => { const cv = $(`#plVuCv${ch}`); if (cv) plVuObserver?.observe(cv); });
function plMeterLoop() {
  PL.raf = 0;
  if (!PL.playing || !dlgPlayer.open) return;
  const now = performance.now();
  const audible = !PL.audio.paused && PL.audio.currentTime > 0;
  let dbs = null;
  if (!PL.useServer && PL.ctx) {
    dbs = plLocalDbs();
    // sound plays but the analyser stays flat for 1.5 s → it cannot see this stream: use server levels
    if (audible && dbs.every((d) => d < PL_DB_FLOOR)) {
      if (!PL.flatSince) PL.flatSince = now;
      else if (now - PL.flatSince > 1500) plUseServerMeter();
    } else PL.flatSince = 0;
  } else if (PL.useServer) {
    dbs = audible ? plServerDbs() : null;
  }
  // server levels come in bursts: the last one is held, but not without sound (network drop: the bars stayed lit)
  if (dbs) { PL.lastDbs = dbs; PL.lastDbsAt = now; } else if (!audible || now - (PL.lastDbsAt || 0) > 1000) PL.lastDbs = null;
  (PL.lastDbs || [PL_DB_FLOOR - 1, PL_DB_FLOOR - 1]).forEach((db, i) => {
    const p = PL.peaks[i];
    p.v = db > p.v ? db : Math.max(db, p.v - 0.4);            // fast attack, ~24 dB/s release
    if (db >= p.hold || now - p.at > 1500) { p.hold = db; p.at = now; }   // 1.5 s peak hold
    const pct = (x) => Math.min(100, Math.max(0, (x - PL_DB_FLOOR) / -PL_DB_FLOOR * 100));
    const ch = i ? 'R' : 'L';
    if (now - (PL_VU[ch].at || 0) >= 33) { PL_VU[ch].at = now; plVuDraw(ch, pct(p.v), p.hold > PL_DB_FLOOR ? pct(p.hold) : -1); }   // 30 images/s
    // the dB figure 10 times a second (text = page layout: at every frame it cost more than the bars)
    if (now - (PL.dbAt?.[i] || 0) >= 100) {
      (PL.dbAt ||= [0, 0])[i] = now;
      const t = p.hold > PL_DB_FLOOR ? `${p.hold.toFixed(1)}` : '—';
      const el = $(`#plVuDb${ch}`);
      if (el.textContent !== t) el.textContent = t;
    }
  });
  PL.raf = requestAnimationFrame(plMeterLoop);
}
function plResetMeters() {
  for (const ch of ['L', 'R']) {
    plVuDraw(ch, 0, -1);
    $(`#plVuDb${ch}`).textContent = '—';
  }
  PL.peaks.forEach((p) => { p.v = -99; p.hold = -99; p.at = 0; });
  PL.lastDbs = null; PL.flatSince = 0; PL.lv = []; PL.lvSince = 0;
}
const PL_PAGE = Math.random().toString(36).slice(2, 12);
function plPlay(id) {
  plEnsureAudio();
  PL.svcId = id || PL.svcId;
  if (!PL.svcId) return;
  plRemember();
  PL.autoResume = false;
  plSetResume(true);
  PL.ctx?.resume?.();
  PL.playing = true;
  PL.muxSince = STATE?.muxSinceMs;   // a later change = multiplex stopped / restarted (plFail: no error)
  PL.lost = null; PL.tries = 0;
  plConnect();
  if (!PL.raf) PL.raf = requestAnimationFrame(plMeterLoop);
  renderPlayer();
  renderMiniPlayer();
}
function plConnect() {
  PL.heard = false;
  plResetMeters();
  plStatus('Connecting… (the decoder needs a few seconds)');
  PL.key = `${PL_PAGE}-${Math.random().toString(36).slice(2, 12)}`;   // this page = one listener for the server (player.js)
  PL.audio.src = `/api/player/stream?id=${encodeURIComponent(PL.svcId)}&k=${PL.key}`;
  PL.audio.load();
  plPrebuffer();
  if (!PL.ctx || PL.useServer) plUseServerMeter();   // no Web Audio, or already known not to work here
}
function plStop() {
  PL.playing = false;
  PL.lost = null; PL.tries = 0; PL.heard = false;
  PL.autoResume = false;
  plSetResume(false);
  clearInterval(PL.bufTimer); PL.bufTimer = 0;
  clearInterval(PL.lvTimer); PL.lvTimer = 0;
  if (PL.audio) { PL.audio.pause(); PL.audio.removeAttribute('src'); PL.audio.load(); }   // closes the stream → server stops dablin/ffmpeg
  if (PL.raf) { cancelAnimationFrame(PL.raf); PL.raf = 0; }
  plResetMeters();
  plStatus('');
  renderPlayer();
  renderMiniPlayer();
  plMediaSession(null);
}
$('#btnPlayer')?.addEventListener('click', async () => {
  PL.svcId = PL.svcId || null;
  PL.listOpen = false;   // phones: the station list opens folded
  resetInfo(dlgPlayer);   // the explanation opens hidden (ⓘ)
  dlgPlayer.returnValue = '';   // Escape keeps the last value: only – minimises
  dlgPlayer.showModal();
  plStatus(PL.playing ? 'Playing' : '');
  renderPlayer();
  renderMiniPlayer();
  if (PL.playing && !PL.raf) PL.raf = requestAnimationFrame(plMeterLoop);   // reopened while playing
  try {
    const info = await api('/api/player/info');
    if (info.missing?.length) plStatus(`Not installed on the server: ${info.missing.join(', ')} (sudo apt install ${info.missing.join(' ')})`, true);
    else if (!info.supported) plStatus(`Player not available in ${info.txMode} mode`, true);
    else if (!STATE?.muxRunning) plStatus('Multiplex off air — press Start first');
  } catch { /* ignore */ }
});
$('#plList')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-pl]');
  if (!b) return;
  PL.listOpen = false;   // phones: the list folds once a station is chosen
  if (PL.playing) plPlay(b.dataset.pl); else { PL.svcId = b.dataset.pl; plRemember(); renderPlayer(); }
});
$('#plListToggle')?.addEventListener('click', () => { PL.listOpen = !PL.listOpen; renderPlayer(); });
$('#plPlay')?.addEventListener('click', () => { if (PL.playing) plStop(); else plPlay(); });
$('#plVol')?.addEventListener('input', plSetVolume);
// ✕ / Escape stop the player (as before); – minimises: the mini player takes over (■ stops, the bar reopens)
dlgPlayer?.addEventListener('close', () => { if (dlgPlayer.returnValue === 'minimize') renderMiniPlayer(); else plStop(); });
$('#mpOpen')?.addEventListener('click', () => $('#btnPlayer')?.click());
$('#mpStop')?.addEventListener('click', (e) => { if (PL.playing) plStop(); else plPlay(e.currentTarget.dataset.pl); });
$('#mpPrev')?.addEventListener('click', () => plStep(-1));
$('#mpNext')?.addEventListener('click', () => plStep(1));

// ── Slides: every slide on air with the station name and DLS. Wall = all the stations; carousel = one
// at a time, every N s (studio screen, full screen). Pictures = the table thumbnails (plNowPlaying: the
// slide on air, decoded slide for direct inputs), so no extra request; updated with the page refresh. ──
const dlgSlides = $('#dlgSlides');
const SL = { mode: 'wall', idx: 0, timer: 0 };
try { Object.assign(SL, JSON.parse(localStorage.getItem('dabcast.slides') || '{}'), { idx: 0, timer: 0 }); } catch { /* defaults */ }
const slEvery = () => (Number(SL.every) === 0 ? 0 : Number(SL.every) || 5);   // 0 = manual (‹ › / arrows only)
const slSave = () => { try { localStorage.setItem('dabcast.slides', JSON.stringify({ mode: SL.mode, every: SL.every, size: SL.size })); } catch { /* ignore */ } };
// fills a tile (wall) or the carousel block: same markup (.sl-img / .sl-name / .sl-dls)
function slFill(el, svc) {
  const np = plNowPlaying(svc);
  const rt = svc.runtime || {};
  const st = String(rt.status || '').toUpperCase();
  const dot = !STATE?.muxRunning ? '' : st === 'ERROR' ? 'err' : st === 'WARNING' ? 'warn' : 'ok';
  const img = el.querySelector('.sl-img img');
  // the table adds &t=<now> on each rotation: compare without it (same picture = no new request)
  const bare = (u) => String(u || '').replace(/&t=\d+$/, '');
  if (np.art) {
    if (bare(img.getAttribute('src')) !== bare(np.art)) img.src = np.art;
    img.hidden = false;
  } else { img.removeAttribute('src'); img.hidden = true; }
  el.querySelector('.sl-noimg').hidden = Boolean(np.art);
  el.querySelector('.sl-name b').textContent = np.name;
  el.querySelector('.sl-dot').className = `sl-dot ${dot}`;
  const cover = !plDirect(svc) && (rt.airSlides || []).includes('cover.jpg');
  el.querySelector('.sl-kind').textContent = !np.art ? '' : plDirect(svc) ? 'encoder' : cover ? 'cover' : 'logo';
  el.querySelector('.sl-dls').textContent = np.dls || '—';
  el.title = `${np.name}${np.dls ? ` — ${np.dls}` : ''}`;
}
function renderSlides() {
  if (!dlgSlides?.open || !STATE) return;
  const list = plServices();
  if (SL.mode !== 'wall') { slShowCar(); return; }
  const wall = $('#slWall');
  const key = list.map((x) => x.id).join(',');
  if (wall._key !== key) {   // station list changed: rebuild; else update in place (no image flicker)
    wall._key = key;
    wall.innerHTML = list.map((x) => `<button type="button" class="sl-tile" data-id="${esc(x.id)}"><span class="sl-img"><img alt="" /><span class="sl-noimg">no slide</span></span><span class="sl-cap"><span class="sl-name"><i class="sl-dot"></i><b></b><em class="sl-kind"></em></span><span class="sl-dls"></span></span></button>`).join('')
      || '<p class="muted">No service on.</p>';
  }
  for (const tile of wall.querySelectorAll('.sl-tile')) {
    const svc = list.find((x) => x.id === tile.dataset.id);
    if (svc) slFill(tile, svc);
  }
}
function slShowCar() {
  const list = plServices();
  if (!list.length) return;
  SL.idx = ((SL.idx % list.length) + list.length) % list.length;
  slFill($('#slCarMain'), list[SL.idx]);
  $('#slCarPos').textContent = `${SL.idx + 1} / ${list.length}`;
}
function slArm() {   // carousel timer: only while the window is open in carousel mode
  clearInterval(SL.timer); SL.timer = 0;
  if (dlgSlides?.open && SL.mode === 'carousel' && slEvery()) SL.timer = setInterval(() => { SL.idx++; slShowCar(); }, slEvery() * 1000);
}
function slStep(d) { SL.idx += d; slShowCar(); slArm(); }   // manual step restarts the count
function slSetMode(mode, idx) {
  SL.mode = mode === 'carousel' ? 'carousel' : 'wall';
  if (idx != null) SL.idx = idx;
  $('#slWall').classList.toggle('hidden', SL.mode !== 'wall');
  $('#slCar').classList.toggle('hidden', SL.mode !== 'carousel');
  $('.sl-every')?.classList.toggle('hidden', SL.mode !== 'carousel');
  $('#slSize')?.classList.toggle('hidden', SL.mode !== 'wall');
  document.querySelectorAll('#slMode button').forEach((b) => {
    const on = b.dataset.mode === SL.mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  slSave();
  renderSlides();
  slArm();
}
$('#btnSlides')?.addEventListener('click', () => {
  slEveryShow();
  slSizeShow();
  $('#slFull').hidden = !document.fullscreenEnabled;   // iPhone: no element full screen
  dlgSlides.showModal();
  slSetMode(SL.mode);
});
$('#slMode')?.addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (b) slSetMode(b.dataset.mode); });
$('#slWall')?.addEventListener('click', (e) => {   // a station → carousel on it
  const t = e.target.closest('.sl-tile');
  if (t) slSetMode('carousel', plServices().findIndex((x) => x.id === t.dataset.id));
});
$('#slPrev')?.addEventListener('click', () => slStep(-1));
$('#slNext')?.addEventListener('click', () => slStep(1));
// buttons, not a <select>: a native select list does not open over a full screen window (Linux)
function slEveryShow() {
  document.querySelectorAll('#slEvery button').forEach((b) => {
    const on = Number(b.dataset.s) === slEvery();
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}
// wall tile size: s / m / l (l = the original size)
function slSizeShow() {
  const size = ['s', 'm', 'l'].includes(SL.size) ? SL.size : window.matchMedia('(max-width: 820px)').matches ? 's' : 'm';   // never chosen: small on phones
  $('#slWall')?.classList.toggle('sl-size-s', size === 's');
  $('#slWall')?.classList.toggle('sl-size-m', size === 'm');
  document.querySelectorAll('#slSize button').forEach((b) => {
    const on = b.dataset.size === size;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}
$('#slSize')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-size]');
  if (!b) return;
  SL.size = b.dataset.size; slSave(); slSizeShow();
});
$('#slEvery')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-s]');
  if (!b) return;
  SL.every = Number(b.dataset.s); slSave(); slEveryShow(); slArm();
});
$('#slFull')?.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  // the window's content, not the <dialog>: browsers refuse full screen for a modal dialog
  else dlgSlides.querySelector('.modal-slides')?.requestFullscreen?.().catch((err) => showToast(`Full screen refused: ${err.message}`, 'error'));
});
dlgSlides?.addEventListener('keydown', (e) => {
  if (SL.mode !== 'carousel' || e.target.closest('select')) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); slStep(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); slStep(1); }
});
dlgSlides?.addEventListener('close', () => {
  clearInterval(SL.timer); SL.timer = 0;
  if (document.fullscreenElement) document.exitFullscreen?.();
});

// ── Audio levels dialog (opened from the "Mux inputs" card) ──
const dlgLevels = $('#dlgLevels');
let LEVEL_TARGET = -6;
try { LEVEL_TARGET = Number(localStorage.getItem('dabcast.levelTarget')) || -6; } catch { /* ignore */ }
let _levelSuggestions = [];   // [{ id, name, from, to }] from the last renderLevels()
const fmtDb = (x) => (Number.isFinite(x) ? x.toFixed(1) : '—');
function renderLevels() {
  const box = $('#lvTable');
  if (!box || !STATE) return;
  _levelSuggestions = [];
  if (!STATE.muxRunning) {
    box.innerHTML = '<div class="mux-stats-off">Off air — start the multiplex to measure audio levels.</div>';
    $('#lvApplyAll').disabled = true;
    return;
  }
  const svcs = viewSort(STATE.preset.services.filter((s) => s.enabled !== false));
  const rows = svcs.map((svc) => {
    const name = esc(svc.identity?.ps8 || svc.id);
    const gain = svc.audio?.gainDb ?? 0;
    const direct = ['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase());
    const pending = svc.runtime?.pendingRestart?.includes('gainDb');
    const st = pending ? { n: 0 } : levelStats(svc);
    let sug, act = '';
    if (direct) sug = '<span class="lv-note">remote encoder — adjust at the source</span>';
    else if (pending) sug = `<span class="buf-tag pend">PENDING</span> <span class="lv-note">encoder not running — ${gain} dB applies at the next mux Start</span>`;
    else if (st.n < LEVEL_MIN_SAMPLES) sug = `<span class="lv-note">measuring… ${st.n}/${LEVEL_MIN_SAMPLES}</span>`;
    else {
      const g = suggestGain(gain, st, LEVEL_TARGET);
      if (g === null) {
        sug = LEVEL_TARGET - st.median >= 1
          ? `<span class="buf-tag ok">OK</span> <span class="lv-note">below target, but peaks already near ${LEVEL_MAX_PEAK_DB} dBFS</span>`
          : '<span class="buf-tag ok">OK</span> <span class="lv-note">no gain change needed</span>';
      }
      else {
        _levelSuggestions.push({ id: svc.id, name: svc.identity?.ps8 || svc.id, from: gain, to: g });
        sug = `<span class="lv-lbl">Suggested gain</span> <b>${g} dB</b> <span class="lv-note">(${g > gain ? '+' : '−'}${Math.abs(g - gain)})${st.clips ? ' — encoder clipping' : st.max > LEVEL_MAX_PEAK_DB ? ' — too close to 0 dBFS' : ''}</span>`;
        act = `<button type="button" class="btn btn-sm" data-act="lv-apply" data-id="${esc(svc.id)}" data-gain="${g}">Apply</button>`;
      }
    }
    const meas = st.n ? `${fmtDb(st.median)}` : '—';
    const tip = st.n ? `${st.n} samples over ${st.minutes.toFixed(1)} min · 95% of peaks below ${fmtDb(st.p95)} dBFS · highest peak ${fmtDb(st.max)} dBFS` : 'no audio measured yet';
    const clip = st.clips ? ` <span class="buf-tag err" title="odr-audioenc reported clipping ${st.clips}× in the window: crackles likely">CLIP ×${st.clips}</span>` : '';
    return `<tr><td class="lv-name"><span>${name}</span>${clip}</td><td class="num" data-l="Typical peak" title="${esc(tip)}">${meas}</td><td class="num${st.n && (st.max > LEVEL_MAX_PEAK_DB || st.clips) ? ' lv-clip' : ''}" data-l="Max">${st.n ? fmtDb(st.max) : '—'}${clip}</td>`
      + `<td class="num" data-l="Gain">${direct ? '—' : `${gain} dB`}</td><td class="lv-sug">${sug}</td><td class="lv-act">${act}</td></tr>`;
  }).join('');
  box.innerHTML = `<table class="lv-table lv-peaks"><thead><tr><th>Service</th><th class="num">Typical peak</th><th class="num">Max</th><th class="num">Gain</th><th>Suggestion</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  $('#lvApplyAll').disabled = !_levelSuggestions.length;
}
function openLevels() {
  if (!dlgLevels) return;
  $('#lvTarget').value = String(LEVEL_TARGET);
  $('#lvWindow').value = String(LEVEL_WINDOW_MS / 60000);
  renderLevels();
  resetInfo(dlgLevels);   // the explanations open hidden (ⓘ)
  dlgLevels.showModal();
}
$('#statsRow')?.addEventListener('click', (e) => { if (e.target.closest('[data-act="levels"]')) openLevels(); });
$('#statsRow')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.closest('[data-act="levels"]')) openLevels(); });
$('#lvTarget')?.addEventListener('change', (e) => {
  LEVEL_TARGET = Number(e.target.value) || -6;
  try { localStorage.setItem('dabcast.levelTarget', String(LEVEL_TARGET)); } catch { /* ignore */ }
  renderLevels();
});
$('#lvWindow')?.addEventListener('change', (e) => {
  LEVEL_WINDOW_MS = (Number(e.target.value) || 5) * 60000;   // longer window: older samples are kept from now on
  try { localStorage.setItem('dabcast.levelWindowMin', String(LEVEL_WINDOW_MS / 60000)); } catch { /* ignore */ }
  renderLevels();
});
$('#btnLevels')?.addEventListener('click', openLevels);
// ── SPI logos page: settings banner + logos of every service in the 4 SPI sizes ──
const dlgSpi = $('#dlgSpi');
let SPI = null;
let spiUploadId = null;
const spiKb = (b) => `${(b / 1024).toFixed(1)} kB`;
async function loadSpi() {
  SPI = await api('/api/spi');
  const st = SPI.settings;
  $('#spiBitrate').value = String(st.bitrate);
  $('#spiProt').value = String(st.protection);
  $('#spiEnabled').checked = st.enabled;
  $('#spiCu').textContent = `${st.cu} CU`;
  $('#spiCu').title = `${SPI.cuFree} CU free in the ensemble (864 CU)`;
  // generator, carousel and capacity: one line under the banner
  const c = SPI.carousel;
  const info = [];
  if (!SPI.generator?.ok) info.push(`<span class="sys-bad">SPI generator unavailable: ${esc(SPI.generator?.reason || '')}</span>`);
  if (st.enabled && c && !c.error) info.push(`Carousel ${spiKb(c.bytes)}, one cycle ≈ ${c.cycleSec >= 120 ? `${Math.round(c.cycleSec / 60)} min` : `${c.cycleSec} s`} at ${st.bitrate} kbps (${c.logos} logos, ${c.services} services${c.epgDocs ? ` · guide: ${c.epgServices} services, ${c.epgDocs} days, ${spiKb(c.epgBytes)}` : ''})`);
  if (st.enabled && c?.error) info.push(`<span class="sys-bad">Carousel not built: ${esc(c.error)}</span>`);
  if (st.enabled && SPI.muxRunning) info.push('<span class="sys-warn">ON AIR: logos and guide are picked up at the next turn of the carousel; activation, bit rate and protection at the next Stop / Start</span>');
  if (!st.enabled) info.push(`<span class="muted">Not broadcast · ${SPI.cuFree} CU free in the ensemble</span>`);
  $('#spiInfo').innerHTML = info.join(' · ');
  const box = (svc, size) => {
    const info = svc.logos[size];
    if (!info) return `<td class="spi-cell"><div class="spi-empty spi-${size}">—</div></td>`;
    const [w, h] = size.split('x').map(Number);
    const scale = w >= 320 ? 1 / 3 : w >= 128 ? 0.5 : 1;   // 320x240 at 1/3, 128x128 at 1/2, small sizes as sent
    return `<td class="spi-cell"><img src="/api/spi/logo/${svc.sid}-${size}.png?v=${info.mtime}" width="${Math.round(w * scale)}" height="${Math.round(h * scale)}" alt="${size}" title="${size} · ${spiKb(info.bytes)}"><div class="spi-kb">${spiKb(info.bytes)}</div></td>`;
  };
  const ens = SPI.ensemble;   // the multiplex logo (shown by receivers for the ensemble), upload only
  const ensRow = ens ? `<tr class="spi-ens">
      <td class="spi-ps">${esc(ens.ps8 || 'Multiplex')}</td><td class="spi-sid">MUX</td>
      ${SPI.sizes.map((sz) => box(ens, sz)).join('')}
      <td class="spi-act">
        <button type="button" class="btn btn-mini" data-spi="up" data-id="${ens.id}" title="Logo of the multiplex (ensemble)">Upload…</button>
        <button type="button" class="btn btn-mini" data-spi="web" data-id="${ens.id}" title="Picture address on the web">From web…</button>
        <button type="button" class="btn btn-mini" data-spi="del" data-id="${ens.id}" ${Object.values(ens.logos).some(Boolean) ? '' : 'disabled'}>Delete</button>
      </td></tr>` : '';
  $('#spiBody').innerHTML = ensRow + SPI.services.map((svc) => `<tr class="${svc.enabled ? '' : 'svc-off'}">
      <td class="spi-ps">${esc(svc.ps8)}</td><td class="spi-sid">${esc(svc.sid.toUpperCase())}</td>
      ${SPI.sizes.map((sz) => box(svc, sz)).join('')}
      <td class="spi-act">
        <button type="button" class="btn btn-mini" data-spi="gen" data-id="${esc(svc.id)}" ${svc.hasSource ? '' : 'disabled title="No slideshow logo for this service"'}>From slideshow</button>
        <button type="button" class="btn btn-mini" data-spi="up" data-id="${esc(svc.id)}">Upload…</button>
        <button type="button" class="btn btn-mini" data-spi="web" data-id="${esc(svc.id)}" title="A picture address, or the SI.xml of the station (RadioDNS): its own logos in the DAB sizes">From web…</button>
        <button type="button" class="btn btn-mini" data-spi="del" data-id="${esc(svc.id)}" ${Object.values(svc.logos).some(Boolean) ? '' : 'disabled'}>Delete</button>
      </td></tr>`).join('') || '<tr><td colspan="7" class="muted">No service.</td></tr>';
}
// Status line of the SPI / EPG dialog: errors in red
function setSpiStatus(text, isError = false) {
  const st = $('#spiStatus');
  if (!st) return;
  st.textContent = text;
  st.classList.toggle('spi-err', isError);
}
async function spiAction(fn, msg) {
  setSpiStatus(msg);
  try { const r = await fn(); await loadSpi(); return r; } catch (e) {
    await loadSpi().catch(() => {});   // the banner shows what the server really kept (e.g. not activated)
    setSpiStatus(`Error: ${e.message || e}`, true);
    return null;
  }
}
// ── SPI / EPG dialog: Programme guide tab ──
let SPI_TAB = 'logos', EPG = null, epgEditId = null;
try { SPI_TAB = localStorage.getItem('dabcast.spiTab') === 'epg' ? 'epg' : 'logos'; } catch { /* ignore */ }
const EPG_SRC = { none: '—', grid: 'Weekly grid', xmltv: 'XMLTV', spixml: 'SPI XML' };
const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const hm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function setSpiTab(tab) {
  SPI_TAB = tab;
  try { localStorage.setItem('dabcast.spiTab', tab); } catch { /* ignore */ }
  document.querySelectorAll('[data-spitab]').forEach((b) => b.classList.toggle('active', b.dataset.spitab === tab));
  $('#spiLogos').hidden = tab !== 'logos';
  $('#spiEpg').hidden = tab !== 'epg';
  const logoActions = dlgSpi?.querySelector('.spi-actions');   // Get all from slideshow logos / Keep existing: logos only
  if (logoActions) logoActions.style.display = tab === 'logos' ? '' : 'none';
  const epgInfo = dlgSpi?.querySelector('.spi-epg-info');   // ⓘ: explanation of the guide tab only
  if (epgInfo) epgInfo.style.display = tab === 'epg' ? '' : 'none';
  if (tab === 'epg') renderEpgList();
}
function renderEpgList() {
  if (!SPI) return;
  $('#epgList').hidden = Boolean(epgEditId);
  $('#epgEdit').hidden = !epgEditId;
  $('#epgBody').innerHTML = SPI.services.map((svc) => {
    const e = svc.epg || { source: 'none', count: 0 };
    const f = e.fetch;
    const fetchNote = f ? (f.ok ? `<div class="spi-kb">fetched ${new Date(f.at).toLocaleString()}</div>` : `<div class="spi-kb sys-bad" title="${esc(f.error || '')}">fetch failed: ${esc((f.error || '').slice(0, 60))}</div>`) : '';
    return `<tr class="${svc.enabled ? '' : 'svc-off'}"><td class="spi-ps">${esc(svc.ps8)}</td><td>${EPG_SRC[e.source] || e.source}${fetchNote}</td>
      <td data-l="On air now">${e.now ? `<span class="t">${hm(e.now.start)}</span> ${esc(e.now.title)}` : '<span class="muted">—</span>'}</td>
      <td data-l="Next">${e.next ? `<span class="t">${hm(e.next.start)}</span> ${esc(e.next.title)}` : '<span class="muted">—</span>'}</td>
      <td class="num${e.count ? '' : ' none'}" data-l="Programmes">${e.count || '—'}</td>
      <td class="spi-act"><button type="button" class="btn btn-mini" data-epg="edit" data-id="${esc(svc.id)}">Edit</button></td></tr>`;
  }).join('') || '<tr><td colspan="6" class="muted">No service.</td></tr>';
}
const gridRow = (r = { days: [1, 2, 3, 4, 5], start: '', end: '', title: '', description: '' }) => `<tr>
    <td><div class="epg-days">${DAYS.map((d, i) => `<label>${d}<input type="checkbox" data-day="${i + 1}" ${r.days.includes(i + 1) ? 'checked' : ''}></label>`).join('')}</div></td>
    <td><input type="time" data-k="start" value="${esc(r.start)}" required></td><td><input type="time" data-k="end" value="${esc(r.end)}" required></td>
    <td><input type="text" data-k="title" maxlength="128" value="${esc(r.title)}" placeholder="Programme title"></td>
    <td><input type="text" data-k="description" maxlength="180" value="${esc(r.description || '')}" placeholder="Description (optional)"></td>
    <td class="spi-act"><button type="button" class="btn btn-mini" data-epg="del-row" title="Remove this line">✕</button></td></tr>`;
const readGrid = () => [...$('#epgGrid').querySelectorAll('tr')].map((tr) => ({
  days: [...tr.querySelectorAll('[data-day]')].filter((c) => c.checked).map((c) => Number(c.dataset.day)),
  start: tr.querySelector('[data-k=start]').value, end: tr.querySelector('[data-k=end]').value,
  title: tr.querySelector('[data-k=title]').value.trim(), description: tr.querySelector('[data-k=description]').value.trim(),
}));
function epgSourceUi() {
  const src = $('#epgSource').value;
  $('#epgGridBox').hidden = src !== 'grid';
  $('#epgWebBox').hidden = !['xmltv', 'spixml'].includes(src);
  $('#epgXmltvBox').hidden = src !== 'xmltv';
  $('#epgFetch').hidden = !['xmltv', 'spixml'].includes(src);
  $('#epgWebHint').textContent = src === 'xmltv'
    ? 'XMLTV file (.xml or .xml.gz) with several days of programmes: load the channels, then choose the one of this station.'
    : src === 'spixml' ? 'Programme information of the station in SPI / RadioDNS XML (ETSI TS 102 818). Put {date} in the URL where the date goes (YYYYMMDD): one file per day is fetched, for today and the next 6 days.' : '';
}
function renderEpgEdit() {
  const d = EPG;
  const svc = SPI.services.find((x) => x.id === d.id);
  $('#epgName').textContent = `${svc?.ps8 || d.id} — programme guide`;
  $('#epgSource').value = d.entry.source || 'none';
  $('#epgGrid').innerHTML = (d.entry.grid || []).map(gridRow).join('');
  $('#epgUrl').value = d.entry.url || '';
  const ch = d.entry.channel || '';
  $('#epgChannel').innerHTML = `<option value="">—</option>${ch ? `<option value="${esc(ch)}" selected>${esc(ch)}</option>` : ''}`;
  $('#epgCopyFrom').innerHTML = '<option value="">—</option>' + SPI.services.filter((x) => x.id !== d.id && x.epg?.source === 'grid').map((x) => `<option value="${esc(x.id)}">${esc(x.ps8)}</option>`).join('');
  const f = d.summary.fetch;
  $('#epgFetchInfo').innerHTML = f ? (f.ok ? `Last fetch ${new Date(f.at).toLocaleString()} · ${d.summary.count} programmes` : `<span class="sys-bad">Last fetch failed: ${esc(f.error || '')}</span>${d.summary.count ? ` — previous guide kept (${d.summary.count})` : ''}`) : '';
  epgSourceUi();
  // preview: today and tomorrow
  const now = Date.now();
  const end = new Date(); end.setHours(0, 0, 0, 0); end.setDate(end.getDate() + 2);
  let day = '';
  $('#epgPreview').innerHTML = d.programmes.filter((p) => p.start < end.getTime()).map((p) => {
    const dd = new Date(p.start).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
    const head = dd !== day ? `<div class="day">${esc(dd)}</div>` : '';
    day = dd;
    return `${head}<div class="${p.start <= now && p.end > now ? 'now' : ''}"><span class="t">${hm(p.start)}–${hm(p.end)}</span>${esc(p.title)}${p.description ? ` <span class="muted">· ${esc(p.description)}</span>` : ''}</div>`;
  }).join('') || (d.entry.source !== 'none' ? '<div class="muted">No programme today or tomorrow.</div>' : '');
}
async function openEpgEdit(id) {
  EPG = await api(`/api/spi/epg/${encodeURIComponent(id)}`);
  epgEditId = id;
  renderEpgList();
  renderEpgEdit();
}
document.querySelectorAll('[data-spitab]').forEach((b) => b.addEventListener('click', () => setSpiTab(b.dataset.spitab)));
$('#epgBody')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-epg="edit"]');
  if (b) openEpgEdit(b.dataset.id).catch((err) => { setSpiStatus(err.message || String(err), true); });
});
$('#epgBack')?.addEventListener('click', async () => { epgEditId = null; await loadSpi().catch(() => {}); renderEpgList(); });
$('#epgSource')?.addEventListener('change', epgSourceUi);
$('#epgAddRow')?.addEventListener('click', () => {
  const rows = readGrid();
  const last = rows[rows.length - 1];
  $('#epgGrid').insertAdjacentHTML('beforeend', gridRow(last ? { days: last.days, start: last.end, end: '', title: '', description: '' } : undefined));
});
$('#epgGrid')?.addEventListener('click', (e) => { if (e.target.closest('[data-epg="del-row"]')) e.target.closest('tr').remove(); });
$('#epgCopyFrom')?.addEventListener('change', async (e) => {
  const from = e.target.value;
  if (!from) return;
  try {
    const d = await api(`/api/spi/epg/${encodeURIComponent(from)}`);
    if (!readGrid().length || confirm('Replace the lines of this grid?')) $('#epgGrid').innerHTML = (d.entry.grid || []).map(gridRow).join('');
  } catch (err) { setSpiStatus(err.message || String(err), true); }
  e.target.value = '';
});
$('#epgLoadCh')?.addEventListener('click', async () => {
  const url = $('#epgUrl').value.trim();
  if (!url) return;
  const cur = $('#epgChannel').value;
  setSpiStatus('Reading the XMLTV file…');
  try {
    const r = await api('/api/spi/epg-channels', { method: 'POST', body: JSON.stringify({ url }) });
    $('#epgChannel').innerHTML = '<option value="">—</option>' + r.channels.map((c) => `<option value="${esc(c.id)}" ${c.id === cur ? 'selected' : ''}>${esc(c.name)} (${esc(c.id)}) · ${c.programmes}</option>`).join('');
    setSpiStatus(`${r.channels.length} channels in this file`);
  } catch (err) { setSpiStatus(err.message || String(err), true); }
});
$('#epgSave')?.addEventListener('click', async () => {
  if (!epgEditId) return;
  const source = $('#epgSource').value;
  const grid = readGrid();
  if (source === 'grid') {
    const bad = grid.findIndex((r) => !r.days.length || !r.start || !r.end || !r.title);
    if (bad >= 0) { setSpiStatus(`Line ${bad + 1}: days, start, end and title are required`, true); return; }
  }
  if (['xmltv', 'spixml'].includes(source) && !/^https?:\/\//i.test($('#epgUrl').value.trim())) { setSpiStatus('Enter the address of the guide (http:// or https://), or choose the source None to remove it', true); return; }
  if (source === 'xmltv' && !$('#epgChannel').value) { setSpiStatus('Choose the channel (Load the channels)', true); return; }
  setSpiStatus(['xmltv', 'spixml'].includes(source) ? 'Saving and fetching the guide…' : 'Saving…');
  try {
    EPG = await api(`/api/spi/epg/${encodeURIComponent(epgEditId)}`, { method: 'PUT', body: JSON.stringify({ source, grid, url: $('#epgUrl').value.trim(), channel: $('#epgChannel').value }) });
    await loadSpi();
    renderEpgEdit();
    setSpiStatus(`Saved · ${EPG.summary.count} programmes in the next 7 days`);
  } catch (err) { setSpiStatus(err.message || String(err), true); }
});
$('#epgFetch')?.addEventListener('click', async () => {
  if (!epgEditId) return;
  setSpiStatus('Fetching the guide…');
  try {
    EPG = await api(`/api/spi/epg/${encodeURIComponent(epgEditId)}/fetch`, { method: 'POST' });
    await loadSpi();
    renderEpgEdit();
    setSpiStatus(EPG.summary.fetch?.ok ? `Fetched · ${EPG.summary.count} programmes` : `Fetch failed: ${EPG.summary.fetch?.error || ''}`, !EPG.summary.fetch?.ok);
  } catch (err) { setSpiStatus(err.message || String(err), true); }
});
$('#btnSpi')?.addEventListener('click', async () => {
  setSpiStatus('');
  try { await loadSpi(); } catch (e) { alert(e.message || String(e)); return; }
  epgEditId = null;
  setSpiTab(SPI_TAB);
  resetInfo(dlgSpi);   // the explanation opens hidden (ⓘ)
  dlgSpi.showModal();
});
// settings banner: saved at once (nothing broadcast yet)
for (const id of ['spiBitrate', 'spiProt', 'spiEnabled']) {
  $(`#${id}`)?.addEventListener('change', () => spiAction(() => api('/api/spi/settings', { method: 'PUT',
    body: JSON.stringify({ bitrate: Number($('#spiBitrate').value), protection: Number($('#spiProt').value), enabled: $('#spiEnabled').checked }) }), 'Saving…')
    .then((r) => { if (r) setSpiStatus('Settings saved'); }));
}
$('#spiGetAll')?.addEventListener('click', async () => {
  const r = await spiAction(() => api('/api/spi/generate', { method: 'POST', body: JSON.stringify({ keepExisting: $('#spiKeep').checked }) }), 'Making the SPI logos…');
  if (r) setSpiStatus(`${r.done.length} service(s) updated, ${r.skipped.length} kept or without slideshow logo${r.failed.length ? `, ${r.failed.length} failed (see Logs)` : ''}`);
});
$('#spiBody')?.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-spi]');
  if (!b) return;
  const id = b.dataset.id;
  if (b.dataset.spi === 'gen') {
    const r = await spiAction(() => api('/api/spi/generate', { method: 'POST', body: JSON.stringify({ id }) }), 'Making the SPI logos…');
    if (r) setSpiStatus(r.done.length ? `${id}: SPI logos made from its slideshow logo` : `${id}: no slideshow logo`);
  } else if (b.dataset.spi === 'web') {
    openSpiWeb(id);
  } else if (b.dataset.spi === 'up') {
    spiUploadId = id;
    $('#spiFile').value = '';
    $('#spiFile').click();
  } else if (b.dataset.spi === 'del' && confirm(`Delete the SPI logos of ${id}?`)) {
    const r = await spiAction(() => api(`/api/spi/${encodeURIComponent(id)}`, { method: 'DELETE' }), 'Deleting…');
    if (r) setSpiStatus(`${id}: SPI logos deleted`);
  }
});
// Logos from the web (picture or SI.xml), in a DABcast dialog: the address used last time for this service is
// shown again; Test = what the address is (nothing written); OK = import. When the PI of the service is not in
// the SI.xml, the station is chosen in a list inside the dialog.
const dlgSpiWeb = $('#dlgSpiWeb');
const SPIWEB = { id: null, pick: null };
function openSpiWeb(id) {
  const row = id === 'ensemble' ? SPI.ensemble : SPI.services.find((x) => x.id === id);
  SPIWEB.id = id; SPIWEB.pick = null;
  $('#spiWebName').textContent = id === 'ensemble' ? `Multiplex (${row?.ps8 || 'ensemble'})` : `${row?.ps8 || id} · SId ${String(row?.sid || '').toUpperCase()}`;
  $('#spiWebUrl').value = row?.webUrl || '';
  spiWebShow('');
  dlgSpiWeb.showModal();
  $('#spiWebUrl').focus();
}
function spiWebShow(html, bad = false) {
  const box = $('#spiWebResult');
  box.hidden = !html;
  box.classList.toggle('bad', bad);
  box.innerHTML = html;
}
function spiWebRender(r) {
  if (r.choices) {
    spiWebShow(`<div style="flex:1"><b>Its PI is not in this SI.xml</b> (${r.choices.length} stations). Choose the station whose logos you want:
      <select id="spiWebPick">${r.choices.map((c) => `<option value="${c.index}" ${c.index === SPIWEB.pick ? 'selected' : ''}>${esc(c.name)}${c.bearers.length ? ` (${esc(c.bearers.join(', '))})` : ''}</option>`).join('')}</select></div>`);
    SPIWEB.pick = Number($('#spiWebPick').value);
    $('#spiWebPick').addEventListener('change', (e) => { SPIWEB.pick = Number(e.target.value); spiWebTest(); });
    return;
  }
  const img = r.preview ? `<img src="${r.preview}" alt="">` : '';
  if (r.from === 'picture') {
    spiWebShow(`${img}<div><b>Picture ${esc(r.format)} ${r.width}×${r.height}</b> · ${(r.bytes / 1024).toFixed(1)} kB<br><span class="muted">The 4 DAB sizes will be made from it.</span></div>`);
  } else {
    const missing = 4 - r.exact.length;
    spiWebShow(`${img}<div><b>${esc(r.service)}</b> ${r.matched ? '<span class="buf-tag ok">FOUND BY PI</span>' : '<span class="buf-tag warn">CHOSEN</span>'}<br>`
      + `${r.exact.length ? `Station's own sizes: ${r.exact.join(', ')}` : 'No logo in the DAB sizes'}${missing ? `<br><span class="muted">${r.exact.length ? 'Others' : 'All'} made from its biggest logo (${r.biggest}).</span>` : ''}</div>`);
  }
}
async function spiWebCall(dryRun) {
  const url = $('#spiWebUrl').value.trim();
  if (!/^https?:\/\//i.test(url)) { spiWebShow('Enter an address starting with http:// or https://', true); return null; }
  spiWebShow(dryRun ? 'Testing…' : 'Downloading the logos…');
  try {
    return await api(`/api/spi/${encodeURIComponent(SPIWEB.id)}/import`, { method: 'POST',
      body: JSON.stringify({ url, dryRun, ...(SPIWEB.pick !== null ? { pick: SPIWEB.pick } : {}) }) });
  } catch (e) { spiWebShow(esc(e.message || String(e)), true); return null; }
}
async function spiWebTest() { const r = await spiWebCall(true); if (r) spiWebRender(r); }
$('#spiWebTest')?.addEventListener('click', spiWebTest);
$('#spiWebUrl')?.addEventListener('input', () => { SPIWEB.pick = null; spiWebShow(''); });
$('#spiWebUrl')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); spiWebTest(); } });
$('#spiWebOk')?.addEventListener('click', async () => {
  const r = await spiWebCall(false);
  if (!r) return;
  if (r.choices) { spiWebRender(r); return; }   // a station to choose first
  dlgSpiWeb.close();
  const name = SPIWEB.id === 'ensemble' ? 'multiplex' : SPIWEB.id;
  await loadSpi().catch(() => {});
  $('#spiStatus').textContent = r.from === 'si'
    ? `${name}: logos of ${r.service}${r.exact.length ? ` — station's own ${r.exact.join(', ')}` : ''}${r.exact.length < 4 ? `${r.exact.length ? ', others' : ''} made from its biggest logo` : ''}`
    : `${name}: SPI logos made from the picture`;
});
$('#spiFile')?.addEventListener('change', () => {
  const file = $('#spiFile').files?.[0];
  if (!file || !spiUploadId) return;
  const id = spiUploadId;
  const rd = new FileReader();
  rd.onload = () => spiAction(() => api(`/api/spi/${encodeURIComponent(id)}/upload`, { method: 'POST', body: JSON.stringify({ dataUrl: rd.result }) }), 'Making the SPI logos…')
    .then((r) => { if (r) setSpiStatus(`${id}: SPI logos made from ${file.name}`); });
  rd.readAsDataURL(file);
});
$('#lvReset')?.addEventListener('click', () => { _levelSamples.clear(); renderLevels(); });
const saveGain = (id, gainDb) => api(`/api/services/${id}`, { method: 'PATCH', body: JSON.stringify({ audio: { gainDb } }) });
// Apply of one service: says which station changed (the player may be on another one) and that it takes a moment
async function applyGain(id, to) {
  const find = () => STATE.preset.services.find((s) => s.id === id);
  const from = find()?.audio?.gainDb ?? 0;
  await saveGain(id, to);
  await refresh();
  const svc = find(), name = svc?.identity?.ps8 || id;
  if (svc?.runtime?.pendingRestart?.includes('gainDb')) showToast(`${name}: gain ${from} → ${to} dB saved — applies when its encoder restarts`, 'success');
  else showToast(`${name}: gain ${from} → ${to} dB applied, heard in a few seconds`, 'success');
}
$('#lvTable')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act="lv-apply"]');
  if (!btn) return;
  btn.disabled = true;
  try {
    await applyGain(btn.dataset.id, Number(btn.dataset.gain));
  } catch (err) {
    showToast(err.message || String(err));
  }
  renderLevels();
});
$('#lvApplyAll')?.addEventListener('click', async (e) => {
  const list = [..._levelSuggestions];
  if (!list.length) return;
  if (!confirm(`Apply ${list.length} suggested gain(s)?\n\n${list.map((x) => `${x.name}: ${x.from} → ${x.to} dB`).join('\n')}\n\nEach encoder restarts (2–3 s gap on that service only).`)) return;
  e.target.disabled = true;
  const failed = [];
  for (const x of list) {
    try { await saveGain(x.id, x.to); } catch (err) { failed.push(`${x.name}: ${err.message || err}`); }
  }
  if (failed.length) showToast(`Not saved — ${failed.join(' · ')}`);
  else showToast(`${list.length} gain(s) applied, heard in a few seconds`, 'success');
  await refresh();
  renderLevels();
});

// ── Loudness (LUFS) tab of the Audio levels dialog: measured on the server, one service at a time ──
let LV_MODE = 'peaks';
try { LV_MODE = localStorage.getItem('dabcast.levelMode') === 'lufs' ? 'lufs' : 'peaks'; } catch { /* ignore */ }
let LOUD = null, LOUD_TIMER = 0;
let LUFS_TARGET = 'avg', LUFS_DUR = 60;
try { LUFS_TARGET = localStorage.getItem('dabcast.lufsTarget') || 'avg'; LUFS_DUR = Number(localStorage.getItem('dabcast.lufsDur')) || 60; } catch { /* ignore */ }
let _lufsSuggestions = [];
const LUFS_TP_CEILING = -1;   // dBTP: a boost never pushes the true peak above
// same rule as suggestLoudnessGain() in server/src/loudness.js (m = measurement brought to the current gain):
// a boost never pushes the true peak above the ceiling, a true peak already above forces a reduction
function suggestLufsGain(cur, m, target) {
  let delta = target - m.lufs, limited = false, peak = false;
  const room = Number.isFinite(m.truePeak) ? LUFS_TP_CEILING - m.truePeak : Infinity;
  if (delta > room) { delta = room; limited = true; peak = room < 0; }
  if (Math.abs(delta) < 1) return { gain: null, limited, peak: false };
  const gain = Math.max(-20, Math.min(20, Math.round((cur + delta) * 2) / 2));
  return { gain: gain === cur ? null : gain, limited, peak };
}
function setLvMode(mode) {
  LV_MODE = mode;
  try { localStorage.setItem('dabcast.levelMode', mode); } catch { /* ignore */ }
  document.querySelectorAll('[data-lvmode]').forEach((b) => b.classList.toggle('active', b.dataset.lvmode === mode));
  $('#lvPeaks').hidden = mode !== 'peaks';
  $('#lvLufs').hidden = mode !== 'lufs';
  const sub = dlgLevels?.querySelector('.modal-sub');   // the subtitle follows the tab
  if (sub) sub.textContent = mode === 'lufs'
    ? 'Perceived loudness (EBU R128) of each service, decoded from the multiplex, one service at a time'
    : 'Peaks measured by odr-dabmux over a sliding window (measured while this page is open)';
  clearInterval(LOUD_TIMER); LOUD_TIMER = 0;
  if (mode === 'lufs' && dlgLevels?.open) { loadLoudness(); LOUD_TIMER = setInterval(loadLoudness, 2000); }
}
async function loadLoudness() {
  try { LOUD = await api('/api/levels/loudness'); } catch (e) { LOUD = { error: e.message || String(e) }; }
  renderLoudness();
}
function renderLoudness() {
  const box = $('#lufsTable');
  if (!box || !STATE) return;
  _lufsSuggestions = [];
  $('#lufsTarget').value = LUFS_TARGET;
  $('#lufsDur').value = String(LUFS_DUR);
  const busy = Boolean(LOUD?.running || LOUD?.queue?.length);
  $('#lufsStop').disabled = !busy;
  const info = [];
  if (LOUD?.error) info.push(`<span class="sys-bad">${esc(LOUD.error)}</span>`);
  if (LOUD?.missing?.length) info.push(`<span class="sys-bad">Not installed on the server: ${esc(LOUD.missing.join(', '))}</span>`);
  if (LOUD && LOUD.supported === false) info.push('<span class="sys-bad">Not available in this output mode</span>');
  if (!STATE.muxRunning) {
    box.innerHTML = '<div class="mux-stats-off">Off air — start the multiplex to measure the loudness.</div>';
    $('#lufsAll').disabled = true; $('#lufsApplyAll').disabled = true;
    $('#lufsInfo').innerHTML = info.join(' · ');
    return;
  }
  $('#lufsAll').disabled = busy || Boolean(LOUD?.missing?.length) || LOUD?.supported === false;
  const svcs = viewSort(STATE.preset.services.filter((s) => s.enabled !== false));
  const res = LOUD?.results || {};
  // measurement brought to the current gain (the gain may have changed since)
  const now = (svc) => {
    const r = res[svc.id];
    if (!r?.ok) return null;
    const d = (svc.audio?.gainDb ?? 0) - (r.gainDb ?? 0);
    return { ...r, lufs: r.lufs + d, truePeak: Number.isFinite(r.truePeak) ? r.truePeak + d : r.truePeak, shifted: d };
  };
  const measured = svcs.map(now).filter(Boolean);
  let target = Number(LUFS_TARGET);
  if (LUFS_TARGET === 'avg') {
    target = measured.length >= 2 ? Math.round(measured.reduce((a, m) => a + m.lufs, 0) / measured.length * 2) / 2 : NaN;
    info.push(measured.length >= 2 ? `Multiplex average: <b>${target} LUFS</b>` : 'Measure at least 2 services to align them on the multiplex average');
  }
  if (LOUD?.running) {
    const svc = svcs.find((s) => s.id === LOUD.running.id);
    const el = Math.min(LOUD.running.seconds, Math.round((Date.now() - LOUD.running.startedAt) / 1000));
    info.push(`Measuring ${esc(svc?.identity?.ps8 || LOUD.running.id)}… ${el}/${LOUD.running.seconds} s${LOUD.queue.length ? ` · ${LOUD.queue.length} queued` : ''}`);
  }
  $('#lufsInfo').innerHTML = info.join(' · ');
  const rows = svcs.map((svc) => {
    const name = esc(svc.identity?.ps8 || svc.id);
    const gain = svc.audio?.gainDb ?? 0;
    const direct = ['ZMQ', 'EDI'].includes(String(svc.input?.mode || '').toUpperCase());
    const pending = svc.runtime?.pendingRestart?.includes('gainDb');
    const r = res[svc.id], m = now(svc);
    const isRun = LOUD?.running?.id === svc.id, queued = LOUD?.queue?.includes(svc.id);
    let sug = '', act = '';
    if (isRun) sug = '<span class="lv-note">measuring…</span>';
    else if (queued) sug = '<span class="lv-note">queued</span>';
    else if (r && !r.ok) sug = `<span class="lv-note">not measured: ${esc(r.error)}</span>`;
    else if (!m) sug = '<span class="lv-note">not measured yet</span>';
    else if (pending) sug = `<span class="buf-tag pend">PENDING</span> <span class="lv-note">${gain} dB applies at the next mux Start</span>`;
    else if (Number.isFinite(target)) {
      const g = suggestLufsGain(gain, m, target);
      const lim = g.peak ? ` <span class="buf-tag err" title="True peak ${m.truePeak.toFixed(1)} dBTP: above ${LUFS_TP_CEILING} dBTP it crackles in receivers — lowered for the peaks, even below the target">TRUE PEAK</span>`
        : g.limited ? ' <span class="buf-tag warn" title="The true peak leaves no room for more gain: the station is as loud as its processing allows">LIMITED</span>' : '';
      if (g.gain === null) sug = `<span class="buf-tag ok">OK</span>${lim || ' <span class="lv-note">no gain change needed</span>'}`;
      else if (direct) sug = `<span class="lv-note">remote encoder — adjust at the source: ${g.gain > gain ? '+' : '−'}${Math.abs(g.gain - gain)} dB</span>`;
      else {
        _lufsSuggestions.push({ id: svc.id, name: svc.identity?.ps8 || svc.id, from: gain, to: g.gain });
        sug = `<span class="lv-lbl">Suggested gain</span> <b>${g.gain} dB</b> <span class="lv-note">(${g.gain > gain ? '+' : '−'}${Math.abs(g.gain - gain)})</span>${lim}`;
        act = `<button type="button" class="btn btn-sm" data-act="lv-apply" data-id="${esc(svc.id)}" data-gain="${g.gain}">Apply</button>`;
      }
    }
    const meas = `<button type="button" class="btn btn-sm" data-act="lufs-measure" data-id="${esc(svc.id)}" ${isRun || queued || LOUD?.missing?.length ? 'disabled' : ''}>Measure</button>`;
    const tip = m ? `${m.seconds} s measured at ${m.gainDb} dB gain${m.shifted ? ` · shown at the current gain (${m.shifted > 0 ? '+' : ''}${m.shifted} dB)` : ''} · ${new Date(m.at).toLocaleTimeString()}` : '';
    const hot = m && Number.isFinite(m.truePeak) && m.truePeak > -0.5;
    const srcClip = hot && gain <= 0 ? ' <span class="buf-tag err" title="True peak at 0 dBTP without added gain: the source itself is probably clipped">SOURCE</span>' : '';
    return `<tr><td class="lv-name"><span>${name}</span>${srcClip}</td><td class="num" data-l="LUFS" title="${esc(tip)}">${m ? `<b>${m.lufs.toFixed(1)}</b>` : '—'}</td>`
      + `<td class="num${hot ? ' lv-clip' : ''}" data-l="True peak">${m && Number.isFinite(m.truePeak) ? m.truePeak.toFixed(1) : '—'}${srcClip}</td>`
      + `<td class="num" data-l="LRA">${m && Number.isFinite(m.lra) ? m.lra.toFixed(1) : '—'}</td>`
      + `<td class="num" data-l="Gain">${direct ? '—' : `${gain} dB`}</td><td class="lv-sug">${sug}</td><td class="lv-act">${meas} ${act}</td></tr>`;
  }).join('');
  box.innerHTML = `<table class="lv-table"><thead><tr><th>Service</th><th class="num">LUFS</th><th class="num">True peak</th><th class="num" title="Loudness range: how much the level varies (dynamics)">LRA</th><th class="num">Gain</th><th>Suggestion</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  $('#lufsApplyAll').disabled = !_lufsSuggestions.length;
}
document.querySelectorAll('[data-lvmode]').forEach((b) => b.addEventListener('click', () => setLvMode(b.dataset.lvmode)));
dlgLevels?.addEventListener('close', () => { clearInterval(LOUD_TIMER); LOUD_TIMER = 0; });
$('#btnLevels')?.addEventListener('click', () => setLvMode(LV_MODE));
$('#statsRow')?.addEventListener('click', (e) => { if (e.target.closest('[data-act="levels"]')) setLvMode(LV_MODE); });
$('#lufsTarget')?.addEventListener('change', (e) => { LUFS_TARGET = e.target.value; try { localStorage.setItem('dabcast.lufsTarget', LUFS_TARGET); } catch { /* ignore */ } renderLoudness(); });
$('#lufsDur')?.addEventListener('change', (e) => { LUFS_DUR = Number(e.target.value) || 60; try { localStorage.setItem('dabcast.lufsDur', String(LUFS_DUR)); } catch { /* ignore */ } });
const lufsMeasure = async (ids) => {
  try { LOUD = await api('/api/levels/loudness', { method: 'POST', body: JSON.stringify({ ids, seconds: LUFS_DUR }) }); } catch (e) { showToast(e.message || String(e)); }
  renderLoudness();
};
$('#lufsAll')?.addEventListener('click', () => lufsMeasure(viewSort(STATE.preset.services.filter((s) => s.enabled !== false)).map((s) => s.id)));
$('#lufsStop')?.addEventListener('click', async () => { try { LOUD = await api('/api/levels/loudness', { method: 'DELETE' }); } catch { /* ignore */ } renderLoudness(); });
$('#lufsTable')?.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  if (b.dataset.act === 'lufs-measure') return lufsMeasure([b.dataset.id]);
  if (b.dataset.act !== 'lv-apply') return;
  b.disabled = true;
  try { await applyGain(b.dataset.id, Number(b.dataset.gain)); } catch (err) { showToast(err.message || String(err)); }
  renderLoudness();
});
$('#lufsApplyAll')?.addEventListener('click', async (e) => {
  const list = [..._lufsSuggestions];
  if (!list.length) return;
  if (!confirm(`Apply ${list.length} suggested gain(s)?\n\n${list.map((x) => `${x.name}: ${x.from} → ${x.to} dB`).join('\n')}\n\nEach encoder restarts (2–3 s gap on that service only).`)) return;
  e.target.disabled = true;
  const failed = [];
  for (const x of list) { try { await saveGain(x.id, x.to); } catch (err) { failed.push(`${x.name}: ${err.message || err}`); } }
  if (failed.length) showToast(`Not saved — ${failed.join(' · ')}`);
  else showToast(`${list.length} gain(s) applied, heard in a few seconds`, 'success');
  await refresh();
  renderLoudness();
});

// ── About dialog ──
const dlgAbout = $('#dlgAbout');
let _odrBinVersions = null;   // { 'ODR-DabMux': '5.1.0', … } from /api/system/info (binary --version)
let aboutTimer = null;

function renderAboutGrid(grid, info) {
  const row = (l, v) => `<span class="about-label">${esc(l)}</span><span class="about-value">${esc(v)}</span>`;
  let html = '';
  const memTotal = SYS_LOAD?.memTotalMb;   // used / total, as the RAM of the System card
  const gb = (mb) => (mb / 1024).toFixed(1);
  html += memTotal && info.memAvailableMb != null ? row('Memory used', `${gb(memTotal - info.memAvailableMb)} / ${gb(memTotal)} GB`)
    : row('Available memory', info.memAvailableMb != null ? `${gb(info.memAvailableMb)} GB` : 'N/A');
  html += row('CPU', info.cpuLoadPct != null ? `${info.cpuLoadPct} %` : 'N/A');
  // same reading as the System card of the header: used and free (the bare "93 %" read as free space)
  const freeGb = SYS_LOAD?.disk?.freeGb;
  html += row('Disk', info.diskUsedPct != null ? `${info.diskUsedPct} % used${freeGb != null ? ` · ${freeGb} GB free` : ''}` : 'N/A');
  // ODR versions: shown in the System and components card (binary versions kept for source builds)
  if (info.versions) _odrBinVersions = info.versions;
  grid.innerHTML = html;
  renderMuxNet($('#aboutMuxNet'), info.muxNet);
}

// What odr-dabmux sends out of the computer (/api/system/info muxNet): measured per TCP client
// ON AIR, estimated for UDP and off air. Local clients (player, odr-dabmod) are not counted.
function renderMuxNet(el, net) {
  if (!el) return;
  if (!net?.outputs?.length) { el.innerHTML = ''; return; }
  const kb = (v) => `${Math.round(v).toLocaleString()} kbit/s`;
  const outs = STATE?.settings?.dabmux?.outputs || [];
  const conf = (o) => outs.find((x) => x.id === o.id) || (o.kind === 'zmq' ? outs.find((x) => x.type === 'zmq' && x.port === o.port) : null);
  const rows = net.outputs.filter((o) => {
    const t = conf(o)?.type;
    if (t === 'hackrf' || t === 'sdr') return o.clients.length > 0;   // local odr-dabmod: never leaves the PC
    if (o.monitor) return o.clients.length > 0;                        // ETI monitoring: shown only with a remote client
    return true;
  });
  // narrow card (≤ 340 px): numbers only in the right column, one indented line per client below its output
  const row = (l, v, cls = '', tip = '') => `<span class="about-label${cls}"${tip ? ` title="${esc(tip)}"` : ''}>${l}</span><span class="about-value${cls}">${v}</span>`;
  const mut = (t) => `<span class="muted">${esc(t)}</span>`;
  const MAX_CLIENTS = 4;
  const tip = 'Payload sent by odr-dabmux, IP / TCP / UDP headers not included (+3-5 %). TCP: measured on each connection; UDP and off air: estimated from the bit rates.';
  let html = `<hr class="about-sep"><div class="mux-stats-title" title="${esc(tip)}">Mux network output <span class="muted">ⓘ</span></div><div class="about-grid net-grid">`;
  // EDI over SRT: sent to the local relay (127.0.0.1, not counted by the server), leaves the PC once a transmitter is connected
  const srtKbps = net.running ? net.outputs.filter((o) => conf(o)?.type === 'edi-srt' && MUX_OUT?.outputs?.find((x) => x.id === o.id)?.srt?.connected).reduce((t, o) => t + o.estimateKbps, 0) : 0;
  if (net.running) html += row('Total leaving the PC', `<b>${esc(kb(net.totalKbps + srtKbps))}</b>`);
  else html += row(mut('Off air: estimate per client'), '');
  for (const o of rows) {
    const name = conf(o)?.name;
    const own = name ? `<span translate="no">${esc(name)} · </span>` : '';   // the user's own name: never translated
    if (conf(o)?.type === 'edi-srt') {   // the .mux only knows the local EDI/UDP leg to the relay: show the SRT port
      const srt = MUX_OUT?.outputs?.find((x) => x.id === o.id)?.srt;
      const label = own + esc(`EDI/SRT :${conf(o).port}`);
      const est = `≈ ${kb(o.estimateKbps)}`;
      if (!net.running) html += row(label, mut(est));
      else if (srt?.connected) html += row(label, mut(est), '', 'SRT: estimated (EDI with PFT; SRT headers and resent packets not included)');
      else html += row(label, mut('no transmitter'), '', `No SRT caller connected (${est} when connected)`);
      continue;
    }
    const kind = o.kind === 'edi' ? `EDI/${o.proto.toUpperCase()}` : o.kind === 'zmq' ? 'ZMQ' : o.monitor ? 'ETI monitor' : 'ETI/TCP';
    const where = o.proto === 'udp' ? ` →\u00a0${o.dest}:${o.port}` : `\u00a0:${o.port}`;
    const label = own + esc(`${kind}${where}`);
    const est = `≈ ${kb(o.estimateKbps)}`;
    if (!net.running) { html += row(label, mut(est)); continue; }
    if (o.proto === 'udp') { html += row(label, o.local ? mut('local') : mut(est), '', o.local ? 'Sent to this PC only' : 'UDP: estimated'); continue; }
    if (!o.clients.length) { html += row(label, mut('no client'), '', `No remote client connected (${est} each)`); continue; }
    const sum = o.clients.reduce((t, c) => t + (c.kbps ?? o.estimateKbps), 0);
    html += row(label, esc(kb(sum)));
    for (const c of o.clients.slice(0, MAX_CLIENTS)) html += row(`→\u00a0${esc(c.peer)}`, c.kbps != null ? esc(kb(c.kbps)) : mut(est), ' net-client');
    if (o.clients.length > MAX_CLIENTS) html += row(mut(`+${o.clients.length - MAX_CLIENTS} more`), '', ' net-client', o.clients.slice(MAX_CLIENTS).map((c) => c.peer).join(', '));
  }
  html += '</div>';
  el.innerHTML = html;
}

function renderAboutUpdateRow(container) {
  if (!container) return;
  if (!_updateInfo) {
    container.innerHTML = '';
    return;
  }
  if (_updateInfo.error) {
    container.innerHTML = `<span class="about-update-badge error" title="${esc(_updateInfo.error)}">⚠ ${esc(_updateInfo.error)}</span>`;
  } else if (_updateInfo.updateAvailable) {
    container.innerHTML = `<button type="button" class="about-update-badge new" id="btnAboutUpdate">${_updateInfo.docker ? `↑ v${esc(_updateInfo.latestVersion)} available — click to see how to update` : `↑ v${esc(_updateInfo.latestVersion)} available — click to update`}</button>`;
    container.querySelector('#btnAboutUpdate')?.addEventListener('click', () => {
      dlgAbout.close();
      showUpdateDialog();
    });
  } else {
    container.innerHTML = `<span class="about-update-badge ok">✓ Up to date</span>`;
  }
}

function renderMuxStats(container, stats) {
  if (!container) return;
  if (!stats?.running) {
    container.innerHTML = '';
    return;
  }
  let html = '<hr class="about-sep"><div class="mux-stats-title">Mux input buffers (odr-dabmux)</div>';
  if (stats.error) {
    html += `<div class="mux-stats-off">Stats unavailable: ${esc(stats.error)}</div>`;
    container.innerHTML = html;
    return;
  }
  const entries = Object.values(stats.inputs || {});
  if (!entries.length) {
    html += '<div class="mux-stats-off">No subchannel data</div>';
    container.innerHTML = html;
    return;
  }
  html += '<div class="mux-stats-grid">';
  for (const inp of entries) {
    html += `<span class="mux-stat-label" translate="no" title="${esc(inp.name)}">${esc(inp.name)}</span>`;
    html += `<span>${bufTag(inp, true)}</span>`;
    html += `<span class="mux-stat-pct">U ${inp.underruns ?? 0} · O ${inp.overruns ?? 0} · ${inp.peakLeft ?? '—'}/${inp.peakRight ?? '—'} dB</span>`;
  }
  html += '</div>';
  container.innerHTML = html;
}

// System and components (operating system, ODR-mmbTools, GStreamer, VLC, dablin…): installed version,
// newest one the system's package sources offer, newest published upstream. Loaded once per opening.
const SYS_DOT = { ok: ['ok', 'up to date'], update: ['warn', 'update available'], source: ['info', 'built from source (not checked)'], present: ['info', 'installed, not from a package (version not checked)'], unknown: ['off', 'could not be checked'], missing: ['err', 'missing (required)'], absent: ['off', 'not installed'] };
const shortVer = (v) => (v ? String(v).replace(/^\d+:/, '').replace(/[+~-].*$/, '') : '—');
function renderSysComponents(el, r) {
  if (!el) return;
  if (!r || r.error) { el.innerHTML = `<div class="about-card-title">System and components</div><div class="mux-stats-off">${esc(r?.error || 'unavailable')}</div>`; return; }
  const o = r.os || {};
  const sys = [o.name, o.arch, o.model].filter(Boolean).join(' · ');
  const comps = r.components || [];
  const missing = comps.filter((c) => c.status === 'missing');
  const updates = comps.filter((c) => c.status === 'update');
  const upstream = comps.filter((c) => c.upstreamNewer);
  // recommended but not installed (stream decoders, VLC, player): a warning, not a grey dot — without
  // GStreamer libav / bad an AAC stream cannot play at all
  const recMissing = comps.filter((c) => c.status === 'absent' && c.role === 'recommended');
  const listsDays = r.aptListsAt ? Math.floor((Date.now() - Date.parse(r.aptListsAt)) / 86400000) : null;
  let summary;
  if (missing.length) summary = `<div class="sys-summary err">✗ Missing: ${esc(missing.map((c) => c.name).join(', '))} — DABcast cannot run a multiplex without ${missing.length > 1 ? 'them' : 'it'} (install-tools.sh installs everything)</div>`;
  else if (recMissing.length || updates.length) {
    summary = (recMissing.length ? `<div class="sys-summary warn">⚠ Recommended, not installed: ${esc(recMissing.map((c) => c.name).join(', '))} — some stream sources (AAC streams, VLC mode…) or tools will not work: <code>sudo bash install-tools.sh --tools-only</code></div>` : '')
      + (updates.length ? `<div class="sys-summary warn">⚠ ${updates.length} update${updates.length > 1 ? 's' : ''} available for this system: <code>sudo apt update &amp;&amp; sudo apt full-upgrade</code></div>` : '');
  }
  else summary = '<div class="sys-summary ok">✓ Everything DABcast needs is installed and up to date for this system</div>';
  if (r.aptOk === false) summary += '<div class="sys-note">The package database did not answer in time: available versions could not be checked (try ↻ again).</div>';
  if (listsDays != null && listsDays > 7) summary += `<div class="sys-note">The package list was last refreshed ${listsDays} days ago: run <code>sudo apt update</code> to see newer versions.</div>`;
  if (upstream.length) summary += `<div class="sys-note">Newer releases on GitHub, not yet in your distribution's packages: ${esc(upstream.map((c) => `${c.name} ${c.upstream}`).join(', '))}.</div>`;
  const groups = new Map();
  for (const c of comps) {
    if (!groups.has(c.group)) groups.set(c.group, '');
    let rows = '';
    const [cls, label] = (c.status === 'absent' && c.role === 'recommended') ? ['warn', 'not installed (recommended)'] : (SYS_DOT[c.status] || ['off', c.status]);
    const binVer = (c.sourceBuild || c.status === 'present') ? _odrBinVersions?.[c.name] : null;
    const installed = c.installed ? shortVer(c.installed) : (c.sourceBuild ? (binVer ? `${binVer} (source)` : 'source build') : c.status === 'present' ? (binVer || 'installed') : '—');
    // same version number, new Debian revision (security fix…): show the revision, not "6.9.11 → 6.9.11"
    const noEpoch = (v) => String(v || '').replace(/^\d+:/, '');
    const latest = c.status !== 'update' ? ''
      : shortVer(c.candidate) !== shortVer(c.installed) ? shortVer(c.candidate) : `rev. ${noEpoch(c.candidate).split(/[-+~]/).pop()}`;
    const up = (latest ? `<span class="sys-new" title="Available for this system: ${esc(c.candidate)}">→ ${esc(latest)}</span> ` : '')
      + (c.upstream ? `<span class="sys-up${c.upstreamNewer ? ' newer' : ''}" title="Newest release published by Opendigitalradio on GitHub">GitHub ${esc(c.upstream)}</span>` : '');
    const tip = [label, c.installed && `package ${c.package} ${c.installed}`, c.candidate && c.candidate !== c.installed && `available ${c.candidate}`, c.path, c.note, c.role !== 'required' && c.role].filter(Boolean).join(' · ');
    rows += `<span class="sys-dot ${cls}" title="${esc(label)}"></span><span class="sys-name" title="${esc(tip)}">${esc(c.name)}</span><span class="sys-ver">${esc(installed)}</span><span class="sys-upcell">${up}</span>`;
    groups.set(c.group, groups.get(c.group) + rows);
  }
  const boxes = `<div class="sys-grid">${[...groups].map(([g, rows]) => `<div class="sys-group">${esc(g)}</div>${rows}`).join('')}</div>`;
  el.innerHTML = `<div class="about-card-title">System and components <a href="#" class="sys-refresh" title="Check again now">↻</a></div>`
    + `<div class="sys-os">${esc(sys || 'unknown system')}${o.kernel ? ` <span class="muted">· kernel ${esc(o.kernel)}</span>` : ''}</div>${summary}${boxes}`;
  el.querySelector('.sys-refresh')?.addEventListener('click', (e) => { e.preventDefault(); loadSysComponents(el, true); });
}
// quiet: the list shown stays while the components are checked again (Sys. info opening)
async function loadSysComponents(el, force = false, quiet = false) {
  if (!el) return;
  const r = el.querySelector('.sys-refresh');
  if (quiet && r) { r.textContent = '↻ checking…'; r.classList.add('busy'); }
  else if (!el.innerHTML || force) el.innerHTML = '<div class="about-card-title">System and components</div><div class="mux-stats-off">Checking the components…</div>';
  try { renderSysComponents(el, await api(`/api/system/components${force ? '?refresh=1' : ''}`)); } catch (e) { renderSysComponents(el, { error: e.message || String(e) }); }
}

async function _refreshAbout(grid, statsEl) {
  const [info, stats] = await Promise.allSettled([
    api('/api/system/info'),
    api('/api/mux/stats')
  ]);
  if (info.status === 'fulfilled') renderAboutGrid(grid, info.value);
  if (stats.status === 'fulfilled') renderMuxStats(statsEl, stats.value);
}

async function showAbout() {
  const grid = $('#aboutGrid');
  const statsEl = $('#aboutMuxStats');
  const verEl = $('#aboutVersion');
  if (!grid) return;
  grid.innerHTML = '<span class="about-label">Loading…</span><span></span>';
  if (statsEl) statsEl.innerHTML = '';
  if (verEl && STATE?.appVersion) verEl.textContent = `DABcast v${STATE.appVersion}`;
  renderAboutUpdateRow($('#aboutUpdateRow'));
  dlgAbout.showModal();
  // last result at once (cached on the server), then checked again: an upgrade made since then shows without ↻
  loadSysComponents($('#aboutComponents')).then(() => { if (dlgAbout.open) loadSysComponents($('#aboutComponents'), true, true); });
  if (!$('#btnCheckUpdate')?.disabled) $('#btnCheckUpdate')?.click();   // same check as the button (read-only: latest release on GitHub)
  try {
    await _refreshAbout(grid, statsEl);
  } catch (e) {
    grid.innerHTML = `<span class="about-label">Error</span><span class="about-value">${esc(String(e.message || e))}</span>`;
  }
  // Live refresh every 2s
  clearInterval(aboutTimer);
  aboutTimer = setInterval(() => _refreshAbout(grid, statsEl).catch(() => {}), 2000);
}

dlgAbout.addEventListener('close', () => {
  clearInterval(aboutTimer);
  aboutTimer = null;
});

$('#btnCheckUpdate')?.addEventListener('click', async () => {
  const btn = $('#btnCheckUpdate');
  const row = $('#aboutUpdateRow');
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  try {
    const data = await api('/api/update/check?force=true');
    if (data?.latestVersion && STATE?.appVersion) {
      const toNums = s => s.replace(/^v/, '').split('.').map(Number);
      const latest = toNums(data.latestVersion);
      const current = toNums(STATE.appVersion);
      let newer = false;
      for (let i = 0; i < 3; i++) {
        if (latest[i] > current[i]) { newer = true; break; }
        if (latest[i] < current[i]) break;
      }
      _updateInfo = { updateAvailable: newer, latestVersion: data.latestVersion, releaseUrl: data.releaseUrl, releaseNotes: data.releaseNotes || null, docker: !!data.docker };
      renderAboutUpdateRow(row);
      render();
    } else if (data?.error) {
      _updateInfo = { error: data.error };
      renderAboutUpdateRow(row);
    }
  } catch (_) {
    if (row) row.innerHTML = '<span class="about-update-badge error">Check failed</span>';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Check for updates'; }
  }
});

// Logo management functions
async function openLogosDialog(serviceId) {
  logoManagingServiceId = serviceId;
  const svc = STATE.preset.services.find(s => s.id === serviceId);
  if (!svc) return;

  $('#logoManageServiceName').textContent = svc.identity.ps8 || serviceId;
  await refreshLogosList();
  dlgManageLogos.showModal();
}

async function refreshLogosList() {
  const list = $('#logosList');
  if (!logoManagingServiceId) {
    list.innerHTML = '<p class="muted">No service selected.</p>';
    return;
  }

  if (logoManagingServiceId === editingId) updateOtherLogos();   // count beside Clear (upload / delete here)
  try {
    const slides = await api(`/api/mot/${logoManagingServiceId}/slides`);
    const generated = (await api(`/api/mot/${logoManagingServiceId}/auto-logo`)).auto;
    // Filter logo.jpg and logo_N.jpg files (exclude cover.jpg and other files)
    const logos = slides.filter(f => /^logo(_\d+)?\.jpg$/i.test(f)).sort();

    if (logos.length === 0) {
      list.innerHTML = '<p class="muted">No logos found. Click "Upload Logo" to add one.</p>';
      return;
    }

    list.innerHTML = logos.map(filename => {
      const url = `/api/mot/${logoManagingServiceId}/slide/${encodeURIComponent(filename)}?t=${Date.now()}`;
      const isMainLogo = filename === 'logo.jpg';
      const deleteBtn = isMainLogo
        ? '<span class="muted" style="font-size: 11px;">Main logo</span>'
        : `<button type="button" class="btn btn-del" data-filename="${esc(filename)}">Delete</button>`;
      return `
        <div class="logo-item">
          <img src="${url}" alt="${esc(filename)}"${!(generated && isMainLogo) ? ` class="can-frame" role="button" tabindex="0" data-filename="${esc(filename)}" title="Click to change the framing of this logo"` : ''} />
          <span class="logo-item-name">${esc(filename)}</span>
          ${deleteBtn}
        </div>
      `;
    }).join('');

    list.querySelectorAll('img.can-frame').forEach((im) => {
      im.addEventListener('click', () => uploadAdditionalLogo(im.dataset.filename));
      im.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); im.click(); } });
    });
    // Add delete event listeners
    list.querySelectorAll('.btn-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        const filename = btn.dataset.filename;
        if (!confirm(`Delete ${filename}?`)) return;
        try {
          await api(`/api/mot/${logoManagingServiceId}/logo/${filename}`, { method: 'DELETE' });
          await refreshLogosList();
          await _forceRefreshSlides(logoManagingServiceId); // Update thumbnail rotation
          showToast('Logo deleted successfully', 'success');
        } catch (err) {
          showToast(String(err.message || err), 'error');
        }
      });
    });
  } catch (err) {
    list.innerHTML = `<p class="muted">Error loading logos: ${esc(String(err.message || err))}</p>`;
  }
}

// again = name of a logo already there, framed again
async function uploadAdditionalLogo(again = '') {
  if (!logoManagingServiceId) {
    showToast('No service selected', 'error');
    return;
  }

  const managedId = logoManagingServiceId;
  let file;
  try { file = again ? await sourceOfLogo(encodeURIComponent(managedId), again) : fileUploadLogo.files[0]; } catch (err) { showToast(String(err.message || err), 'error'); return; }
  if (!file) return;

  // Check file type
  if (!file.type.startsWith('image/')) {
    showToast('Please select an image file', 'error');
    return;
  }

  try {
    fileUploadLogo.value = '';   // the same file can be chosen again with another framing
    const pic = await chooseFraming(file, Boolean(again));
    if (!pic || logoManagingServiceId !== managedId) return;

    // Upload to server
    await api(`/api/mot/${logoManagingServiceId}/upload-logo`, {
      method: 'POST',
      body: JSON.stringify(again ? { ...pic, replace: again } : pic)
    });

    showToast('Logo uploaded successfully! (320×240 JPEG)', 'success');
    await refreshLogosList();
    await _forceRefreshSlides(logoManagingServiceId); // Update thumbnail rotation
    // Update SLS preview if the managed service is currently open in the metadata tab
    if (logoManagingServiceId === editingId) {
      const img = $('#slsImg');
      if (img) {
        img.src = `/api/mot/${encodeURIComponent(logoManagingServiceId)}/logo?ts=${Date.now()}`;
        img.style.display = 'block';
        $('#slsImgWrap')?.classList.remove('no-logo');
        img.onerror = () => {
          img.removeAttribute('src');
          img.style.display = 'none';
          $('#slsImgWrap')?.classList.add('no-logo');
        };
      }
    }
  } catch (err) {
    showToast(String(err.message || err), 'error');
  }
}

// ── Auth dialog ──
function showAuth() {
  const dlg = $('#dlgAuth');
  $('#a_user').value = STATE?.authUser || '';
  $('#a_pass').value = '';
  $('#a_pass2').value = '';
  $('#authError').classList.add('hidden');
  // Automatic updates: folded at each opening (its summary says whether it is on)
  try { localStorage.setItem('dabcast.metaFold', JSON.stringify({ ...metaFoldState(), autoupd: true })); } catch { /* ignore */ }
  applyMetaFold();
  dlg.showModal();
  loadWebPort();
  loadAutoUpdate();
}

// Settings › Automatic updates
const AU_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function renderAutoUpdate(c) {
  $('#au_on').checked = c.enabled;
  $('#au_on').disabled = !!c.docker;   // Docker: updates = a new image (docker compose pull), never a package
  $('#au_time').value = c.time;
  $('#au_delay').value = String(c.delayDays);
  $('#au_days').innerHTML = AU_DAYS.map((d, i) => `<label><input type="checkbox" data-au-day="${i + 1}" ${c.days.includes(i + 1) ? 'checked' : ''}> ${d}</label>`).join('');
  $('#au_now').textContent = `server time ${c.serverTime}`;
  if ($('#metaSumAutoUpd')) $('#metaSumAutoUpd').textContent = !c.enabled ? 'off'
    : `on · ${c.time} · ${c.days.length === 7 ? 'every day' : c.days.map((d) => AU_DAYS[d - 1]).join(' ')}`;
  const l = c.last;
  $('#autoUpdLast').innerHTML = [
    `Installed: v${esc(c.current)}`,
    c.docker ? 'Running in Docker: automatic updates are not available here — replace the image (docker compose pull && docker compose up -d)' : '',
    l ? `<span class="${l.ok ? 'sys-ok' : 'sys-bad'}">Last automatic update (${esc(new Date(l.at).toLocaleString())}): ${esc(l.message)}</span>` : '',
    c.skip.length ? `Never installed again (rolled back): ${c.skip.map((v) => `v${esc(v)}`).join(', ')}` : '',
  ].filter(Boolean).join('<br>');
}
async function loadAutoUpdate() {
  // Save stays off until the saved settings are shown: an early click saved the defaults over them
  $('#btnAutoUpdSave').disabled = true;
  try { renderAutoUpdate(await api('/api/update/auto')); $('#btnAutoUpdSave').disabled = false; } catch (e) { $('#autoUpdLast').textContent = e.message || String(e); }
}
$('#btnAutoUpdSave')?.addEventListener('click', async () => {
  const days = [...document.querySelectorAll('[data-au-day]')].filter((c) => c.checked).map((c) => Number(c.dataset.auDay));
  if ($('#au_on').checked && !days.length) { $('#autoUpdLast').textContent = 'Tick at least one day'; return; }
  try {
    renderAutoUpdate(await api('/api/update/auto', { method: 'PUT', body: JSON.stringify({ enabled: $('#au_on').checked, time: $('#au_time').value, delayDays: Number($('#au_delay').value), days }) }));
    showToast($('#au_on').checked ? 'Automatic updates on' : 'Automatic updates off', 'success');
  } catch (e) { $('#autoUpdLast').textContent = e.message || String(e); }
});

// Settings › Web server: port of the web interface (applied at the next DABcast start)
let WEB_PORT = null;   // last /api/settings/web answer
function webPortMsg(text, cls = '') {
  const el = $('#webPortMsg');
  el.textContent = text;
  el.className = `meta-help${cls ? ` json-status ${cls}` : ''}`;
}
async function loadWebPort() {
  WEB_PORT = null;
  try {
    WEB_PORT = await api('/api/settings/web');
    $('#s_port').value = WEB_PORT.savedPort;
    $('#webPortNow').textContent = `now ${WEB_PORT.port}`;
    const locked = Boolean(WEB_PORT.envPort);
    $('#s_port').disabled = locked;
    $('#btnPortSave').disabled = locked;
    $('#btnPortSave').textContent = WEB_PORT.canRestart ? 'Save & restart' : 'Save';
    if (locked) webPortMsg(`PORT=${WEB_PORT.envPort} is set in /etc/default/dabcast: change it there, then sudo systemctl restart dabcast.`, 'err');
    else if (!WEB_PORT.canRestart) webPortMsg('DABcast does not run as the systemd service here: the port is saved, restart DABcast by hand to apply it.');
    else webPortMsg('Save & restart saves the port and restarts DABcast: the interface reopens at the new port. ON AIR, the multiplex is cut for about 10 s (autoStart puts it back on air).');
  } catch (err) {
    webPortMsg(err.message || String(err), 'err');
  }
}
// Save & restart: confirm (port change + mux cut), save, restart, then open the new address
$('#btnPortSave')?.addEventListener('click', async () => {
  if (!WEB_PORT) return;   // settings not loaded yet
  const port = Number($('#s_port').value);
  const cur = WEB_PORT.port;
  if (port === cur) {   // current port: nothing to restart (also cancels a port saved earlier without restart)
    try { if (WEB_PORT?.savedPort !== cur) await api('/api/settings/web', { method: 'POST', body: JSON.stringify({ port }) }); } catch (err) { webPortMsg(err.message || String(err), 'err'); return; }
    WEB_PORT = { ...WEB_PORT, savedPort: cur };
    webPortMsg(`DABcast already uses port ${cur}.`, 'ok');
    return;
  }
  const url = `${location.protocol}//${location.hostname}:${port}/`;
  // check the port first (range, broadcast chain, already in use): an error shows here, before any question
  try {
    await api('/api/settings/web', { method: 'POST', body: JSON.stringify({ port, dryRun: true }) });
  } catch (err) {
    webPortMsg(err.message || String(err), 'err');
    return;
  }
  if (WEB_PORT?.canRestart && !confirm(`Change the web interface port from ${cur} to ${port} and restart DABcast now?\n\n`
    + `• The interface reopens at ${url} (update your bookmarks).\n`
    + (STATE?.muxRunning
      ? '• ON AIR: the multiplex is cut and ALL services go off air for about 10 s; autoStart puts it back on air.'
      : '• The multiplex is off air: no broadcast is interrupted.'))) return;
  try {
    await api('/api/settings/web', { method: 'POST', body: JSON.stringify({ port }) });
  } catch (err) {
    webPortMsg(err.message || String(err), 'err');
    return;
  }
  if (!WEB_PORT?.canRestart) { webPortMsg(`Port ${port} saved — restart DABcast to apply it.`, 'ok'); return; }
  try {
    clearInterval(refreshTimer);
    await api('/api/system/restart', { method: 'POST', body: '{}' });
  } catch (err) {
    webPortMsg(err.message || String(err), 'err');
    return;
  }
  // wait for the new server, then open it (the session cookie is not tied to the port)
  $('#btnPortSave').disabled = true;
  webPortMsg(`Restarting… the interface reopens at ${url}`, 'ok');
  const t0 = Date.now();
  const tryOpen = async () => {
    try { await fetch(`${url}login.html`, { mode: 'no-cors', cache: 'no-store' }); location.href = url; return; } catch { /* not up yet */ }
    if (Date.now() - t0 < 60000) setTimeout(tryOpen, 2000);
    else webPortMsg(`DABcast did not answer at ${url} — check the service (sudo systemctl status dabcast).`, 'err');
  };
  setTimeout(tryOpen, 6000);
});
$('#btnAuth').addEventListener('click', showAuth);
$('#btnPwdBanner')?.addEventListener('click', showAuth);

$('#dlgAuth').querySelectorAll('[data-action="auth-cancel"]').forEach((b) => b.addEventListener('click', () => {
  $('#dlgAuth').close();
}));

$('#btnAuthSave').addEventListener('click', async () => {
  const errEl = $('#authError');
  errEl.classList.add('hidden');
  const username = $('#a_user').value.trim();
  const password = $('#a_pass').value;
  const password2 = $('#a_pass2').value;

  if (!username || !password) {
    errEl.textContent = 'Username and password required';
    errEl.classList.remove('hidden');
    return;
  }
  if (password !== password2) {
    errEl.textContent = 'Passwords do not match';
    errEl.classList.remove('hidden');
    return;
  }
  if (password.length < 10) {
    errEl.textContent = 'Password must be at least 10 characters';
    errEl.classList.remove('hidden');
    return;
  }
  const weak = ['dabcast','password','admin','administrator','1234567890','12345678901','123456789012','qwerty1234','letmein1234','changeme123'];
  if (weak.includes(password.toLowerCase())) {
    errEl.textContent = 'This password is too common, please choose a stronger one';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    // Stop periodic refresh AND abort any in-flight request
    clearInterval(refreshTimer);
    if (refreshAbort) refreshAbort.abort();
    await api('/api/auth', {
      method: 'PATCH',
      body: JSON.stringify({ username, password })
    });
    $('#dlgAuth').close();
    showToast('Password changed!', 'success');
    pwdDialogShown = false;
    // The server refreshes the signed session cookie with the new credentials.
    refreshTimer = setInterval(refresh, 2500);
    await refresh();
  } catch (err) {
    // Restart periodic refresh on failure
    refreshTimer = setInterval(refresh, 2500);
    errEl.textContent = String(err.message || err);
    errEl.classList.remove('hidden');
  }
});

async function signOut() {
  try {
    await fetch('/api/logout', { method: 'POST' });
  } finally {
    window.location.replace('/login.html');
  }
}
$('#btnLogout')?.addEventListener('click', signOut);
$('#btnSignOut')?.addEventListener('click', signOut);

// ── Telegram dialog ──
const dlgTelegram = $('#dlgTelegram');

function renderTelegramStatus(config) {
  const status = $('#telegramStatus');
  if (!config.configured) {
    status.innerHTML = '<div class="info-row"><span class="pill off">NOT CONFIGURED</span></div>';
  } else if (config.enabled) {
    status.innerHTML = '<div class="info-row"><span class="pill ok">ACTIVE</span> Alerts are being sent.</div>';
  } else {
    status.innerHTML = '<div class="info-row"><span class="pill warn">DISABLED</span> Configuration is preserved.</div>';
  }
}

async function showTelegram() {
  const errEl = $('#telegramError');
  errEl.classList.add('hidden');
  $('#tg_token').value = '';
  $('#tg_token').type = 'password';

  try {
    const config = await api('/api/telegram');
    $('#tg_enabled').checked = Boolean(config.enabled);
    $('#tg_chat_id').value = config.chatId || '';
    $('#tg_min_level').value = config.minLevel || 'ERROR';
    $('#tg_silent').checked = Boolean(config.silent);
    $('#tg_recovery_outputs').checked = Boolean(config.recoveryOutputs);
    $('#tg_recovery_services').checked = Boolean(config.recoveryServices);
    $('#telegramTokenHint').textContent = config.tokenConfigured
      ? `Token saved (${config.tokenHint}). Leave blank to keep it.`
      : 'No token saved.';
    renderTelegramStatus(config);
    // Webhook tab (ntfy, Discord…): opens on the channel in use (webhook when only it is on)
    let wh = null;
    try { wh = await api('/api/webhook'); fillWebhook(wh); } catch { /* older server: Telegram only */ }
    $('#alDotTelegram').className = `al-dot ${config.enabled && config.configured ? 'on' : 'off'}`;
    $('#alDotWebhook').className = `al-dot ${wh?.enabled && wh?.configured ? 'on' : 'off'}`;
    try { fillReport(await api('/api/alerts/report')); } catch { /* older server: no Report tab content */ }
    alShowTab(wh?.enabled && !config.enabled ? 'webhook' : 'telegram');
    dlgTelegram.showModal();
  } catch (err) {
    showToast(err.message || String(err));
  }
}

async function saveTelegramConfig({ close = true } = {}) {
  const errEl = $('#telegramError');
  errEl.classList.add('hidden');
  try {
    const payload = {
      enabled: $('#tg_enabled').checked,
      token: $('#tg_token').value.trim(),
      chatId: $('#tg_chat_id').value.trim(),
      minLevel: $('#tg_min_level').value,
      silent: $('#tg_silent').checked,
      recoveryOutputs: $('#tg_recovery_outputs').checked,
      recoveryServices: $('#tg_recovery_services').checked
    };
    const result = await api('/api/telegram', {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    $('#tg_token').value = '';
    $('#telegramTokenHint').textContent = result.configured
      ? 'Token saved. Leave blank to keep it.'
      : 'No token saved.';
    renderTelegramStatus(result);
    showToast('Telegram configuration saved', 'success');
    refreshAlertsDot();
    if (close) dlgTelegram.close();
    return true;
  } catch (err) {
    errEl.textContent = String(err.message || err);
    errEl.classList.remove('hidden');
    return false;
  }
}

$('#btnTelegram')?.addEventListener('click', showTelegram);
$('#btnAuthTile')?.addEventListener('click', () => $('#btnAuth')?.click());   // phones: Settings tile = the ⚙ button
// header: green dot on Alerts while Telegram or the webhook sends alerts (read at load and after each save)
async function refreshAlertsDot() {
  const dot = $('#alertsDot');
  if (!dot) return;
  const on = (c) => Boolean(c?.enabled && c?.configured);
  const [tg, wh] = await Promise.all([api('/api/telegram').catch(() => null), api('/api/webhook').catch(() => null)]);
  dot.classList.toggle('hidden', !(on(tg) || on(wh)));
}
dlgTelegram?.querySelectorAll('[data-action="telegram-cancel"]').forEach((b) => b.addEventListener('click', () => dlgTelegram.close()));
$('#btnToggleTelegramToken')?.addEventListener('click', () => {
  const input = $('#tg_token');
  input.type = input.type === 'password' ? 'text' : 'password';
});
$('#btnTelegramSave')?.addEventListener('click', () => saveTelegramConfig());
$('#btnTelegramTest')?.addEventListener('click', async () => {
  if (!await saveTelegramConfig({ close: false })) return;
  try {
    await api('/api/telegram/test', { method: 'POST', body: '{}' });
    showToast('Test message sent to Telegram', 'success');
  } catch (err) {
    const errEl = $('#telegramError');
    errEl.textContent = String(err.message || err);
    errEl.classList.remove('hidden');
  }
});

// ── Alerts dialog, Webhook tab (ntfy on phones, Discord, Slack / Mattermost / Google Chat, Gotify, JSON) ──
const WEBHOOK_HELP = {
  ntfy: ['https://ntfy.sh/your-secret-topic', 'Install the ntfy app (Android / iOS, free, no account), subscribe to a topic with a name hard to guess (anyone knowing it can read it), and paste its address here: https://ntfy.sh/<topic>, or your own ntfy server. Errors ring the phone (top priority).'],
  discord: ['https://discord.com/api/webhooks/…', 'Discord: channel settings → Integrations → Webhooks → New webhook → Copy webhook URL.'],
  slack: ['https://hooks.slack.com/services/…', 'Slack: incoming webhook of an app (api.slack.com/apps). Mattermost: Integrations → Incoming webhooks. Google Chat: space → Apps & integrations → Webhooks.'],
  gotify: ['https://gotify.example.com/message?token=…', 'Your Gotify server, with the token of an application: https://<server>/message?token=<token>.'],
  json: ['https://…', 'Sends a JSON object { host, level, scope, message, timestamp, text } by POST — Home Assistant (/api/webhook/<id>), n8n, Node-RED, Uptime Kuma (push)…'],
};
function alShowTab(tab) {
  $('#alTelegram').classList.toggle('hidden', tab !== 'telegram');
  $('#alWebhook').classList.toggle('hidden', tab !== 'webhook');
  $('#alReport')?.classList.toggle('hidden', tab !== 'report');
  document.querySelectorAll('#alTabs [data-al]').forEach((b) => {
    b.classList.toggle('active', b.dataset.al === tab);
    b.setAttribute('aria-selected', b.dataset.al === tab ? 'true' : 'false');
  });
}
document.querySelectorAll('#alTabs [data-al]').forEach((b) => b.addEventListener('click', () => alShowTab(b.dataset.al)));
let whSavedHint = '';   // the saved address is never sent back by the server: shown masked in the empty field
function webhookHelp() {
  const [ph, help] = WEBHOOK_HELP[$('#wh_format').value] || WEBHOOK_HELP.json;
  $('#wh_url').placeholder = whSavedHint ? `Saved: ${whSavedHint} — type a new address to replace it` : ph;
  $('#webhookHelp').textContent = help;
}
$('#wh_format')?.addEventListener('change', webhookHelp);
function renderWebhookStatus(config) {
  const st = $('#webhookStatus');
  if (!config.configured) st.innerHTML = '<div class="info-row"><span class="pill off">NOT CONFIGURED</span></div>';
  else if (config.enabled) st.innerHTML = '<div class="info-row"><span class="pill ok">ACTIVE</span> Alerts are being sent.</div>';
  else st.innerHTML = '<div class="info-row"><span class="pill warn">DISABLED</span> Configuration is preserved.</div>';
  $('#alDotWebhook').className = `al-dot ${config.enabled && config.configured ? 'on' : 'off'}`;
}
function fillWebhook(config) {
  $('#webhookError').classList.add('hidden');
  $('#wh_enabled').checked = Boolean(config.enabled);
  $('#wh_format').value = config.format || 'ntfy';
  $('#wh_min_level').value = config.minLevel || 'ERROR';
  $('#wh_recovery_outputs').checked = Boolean(config.recoveryOutputs);
  $('#wh_recovery_services').checked = Boolean(config.recoveryServices);
  $('#wh_url').value = '';
  whSavedHint = config.configured ? config.urlHint : '';
  $('#webhookUrlHint').textContent = config.configured ? `Address saved (${config.urlHint}). Leave blank to keep it.` : 'No address saved.';
  webhookHelp();
  renderWebhookStatus(config);
}
async function saveWebhookConfig({ close = true, quiet = false } = {}) {
  const errEl = $('#webhookError');
  errEl.classList.add('hidden');
  try {
    const result = await api('/api/webhook', {
      method: 'PUT',
      body: JSON.stringify({
        enabled: $('#wh_enabled').checked,
        url: $('#wh_url').value.trim(),
        format: $('#wh_format').value,
        minLevel: $('#wh_min_level').value,
        recoveryOutputs: $('#wh_recovery_outputs').checked,
        recoveryServices: $('#wh_recovery_services').checked
      })
    });
    // the address typed stays in the field (it used to be cleared at each Save / Send test)
    whSavedHint = result.configured ? result.urlHint : '';
    $('#webhookUrlHint').textContent = result.configured ? `Address saved (${result.urlHint}). Leave blank to keep it.` : 'No address saved.';
    renderWebhookStatus(result);
    if (!quiet) showToast('Webhook configuration saved', 'success');
    refreshAlertsDot();
    if (close) dlgTelegram.close();
    return true;
  } catch (err) {
    errEl.textContent = String(err.message || err);
    errEl.classList.remove('hidden');
    return false;
  }
}
$('#btnWebhookSave')?.addEventListener('click', () => saveWebhookConfig());
$('#btnWebhookTest')?.addEventListener('click', async () => {
  if (!await saveWebhookConfig({ close: false, quiet: true })) return;
  try {
    await api('/api/webhook/test', { method: 'POST', body: '{}' });
    showToast('Test message sent', 'success');
  } catch (err) {
    const errEl = $('#webhookError');
    errEl.textContent = `Test failed: ${String(err.message || err)}`;
    errEl.classList.remove('hidden');
  }
});

// ── Alerts dialog, Report tab: daily / weekly / monthly summary sent through the alert channels ──
const REPORT_LABEL = { daily: 'every day', weekly: 'every Monday', monthly: 'on the 1st of each month' };
function renderReportStatus(cfg) {
  const st = $('#reportStatus');
  const ch = (cfg.channels || []).join(' + ');
  if (cfg.frequency === 'off') st.innerHTML = '<div class="info-row"><span class="pill off">OFF</span> No scheduled report.</div>';
  else if (!ch) st.innerHTML = `<div class="info-row"><span class="pill warn">NO CHANNEL</span> Scheduled ${esc(REPORT_LABEL[cfg.frequency])} at ${esc(cfg.time)}, but Telegram and the webhook are off.</div>`;
  else st.innerHTML = `<div class="info-row"><span class="pill ok">ACTIVE</span> Sent ${esc(REPORT_LABEL[cfg.frequency])} at ${esc(cfg.time)} to ${esc(ch)}.</div>`;
  $('#alDotReport').className = `al-dot ${cfg.frequency !== 'off' && ch ? 'on' : 'off'}`;
}
function fillReport(cfg) {
  $('#reportError').classList.add('hidden');
  $('#rp_frequency').value = cfg.frequency || 'off';
  $('#rp_time').value = cfg.time || '08:00';
  $('#rpPreview').classList.add('hidden');
  renderReportStatus(cfg);
}
// preview lines coloured from their mark (the messages keep the emoji only: no colour in messaging apps)
const REPORT_LINE_CLASS = [['📋', 'rp-head'], ['📡', 'rp-head'], ['🔴', 'rp-err'], ['🟠', 'rp-warn'], ['🟡', 'rp-sys'], ['🟢', 'rp-ok'], ['  ', 'rp-detail'], ['(', 'rp-detail'], ['…', 'rp-detail']];
function reportPreviewHtml(text) {
  return text.split('\n').map((l) => {
    const cls = REPORT_LINE_CLASS.find(([m]) => l.startsWith(m))?.[1];
    if (!cls) return esc(l);
    // the colour dots drawn in CSS: 🟠 🟡 🟢 are missing from many desktop fonts (empty squares)
    const dot = /^(🔴|🟠|🟡|🟢) /u.exec(l);
    return dot ? `<span class="${cls}"><i class="rp-dot"></i>${esc(l.slice(dot[0].length))}</span>` : `<span class="${cls}">${esc(l)}</span>`;
  }).join('\n');
}
function reportError(err) {
  const errEl = $('#reportError');
  errEl.textContent = String(err?.message || err);
  errEl.classList.remove('hidden');
}
async function saveReportConfig({ close = true } = {}) {
  $('#reportError').classList.add('hidden');
  try {
    const cfg = await api('/api/alerts/report', { method: 'PUT', body: JSON.stringify({ frequency: $('#rp_frequency').value, time: $('#rp_time').value || '08:00' }) });
    renderReportStatus(cfg);
    showToast('Report settings saved', 'success');
    if (close) dlgTelegram.close();
    return true;
  } catch (err) { reportError(err); return false; }
}
async function reportNow(preview) {
  $('#reportError').classList.add('hidden');
  const btn = $(preview ? '#btnReportPreview' : '#btnReportSend');
  btn.disabled = true;
  try {
    const r = await api('/api/alerts/report/send', { method: 'POST', body: JSON.stringify({ preview, frequency: $('#rp_frequency').value }) });
    const pre = $('#rpPreview');
    pre.innerHTML = reportPreviewHtml(r.text || '')
      + (r.parts > 1 ? `\n\n<span class="rp-detail">— sent in ${r.parts} messages (channel size limit) —</span>` : '');
    pre.classList.remove('hidden');
    if (!preview) showToast(`Report sent to ${(r.channels || []).join(' + ')}${r.parts > 1 ? ` (${r.parts} messages)` : ''}`, 'success');
  } catch (err) { reportError(err); }
  finally { btn.disabled = false; }
}
$('#btnReportSave')?.addEventListener('click', () => saveReportConfig());
$('#btnReportPreview')?.addEventListener('click', () => reportNow(true));
$('#btnReportClear')?.addEventListener('click', async () => {
  if (!confirm('Clear the report history?\n\nThe next reports will only cover the events from now on. The log of the Log tab is not touched.')) return;
  $('#reportError').classList.add('hidden');
  try {
    await api('/api/alerts/report/history', { method: 'DELETE' });
    showToast('Report history cleared', 'success');
    if (!$('#rpPreview').classList.contains('hidden')) reportNow(true);
  } catch (err) { reportError(err); }
});
// the preview already shown follows the period chosen (nothing sent)
$('#rp_frequency')?.addEventListener('change', () => { if (!$('#rpPreview').classList.contains('hidden')) reportNow(true); });
$('#btnReportSend')?.addEventListener('click', () => reportNow(false));

// events
$('#btnAbout').addEventListener('click', showAbout);
$('#btnLegal')?.addEventListener('click', () => {
  const ver = $('#legalVersion');
  if (ver && STATE?.appVersion) ver.textContent = `v${STATE.appVersion}`;
  $('#dlgLegal').showModal();
});

// ── Update dialog ──────────────────────────────────────────────────────────
const dlgUpdate = $('#dlgUpdate');
let _updatePollingTimer = null;

function showUpdateDialog() {
  if (!dlgUpdate || !_updateInfo?.updateAvailable) return;
  $('#updateCurrentVer').textContent = STATE?.appVersion ? `v${STATE.appVersion}` : '—';
  $('#updateNewVer').textContent = `v${_updateInfo.latestVersion}`;
  const sub = $('#updateDialogSub');
  if (sub) sub.textContent = `A new version of DABcast is available (v${_updateInfo.latestVersion})`;
  const warn = $('#updateOnAirWarning');
  const onAir = !!STATE?.muxRunning;
  const docker = !!_updateInfo.docker;   // Docker: the image is replaced, nothing installed from the page
  if (warn) warn.classList.toggle('hidden', !onAir || docker);   // ON AIR: allowed, the server stops and restarts the mux
  $('#updateDockerNote')?.classList.toggle('hidden', !docker);
  $('#btnUpdateStart')?.classList.toggle('hidden', docker);
  const changelogEl = $('#updateChangelog');
  if (changelogEl) {
    if (_updateInfo.releaseNotes) {
      changelogEl.textContent = _updateInfo.releaseNotes;
      changelogEl.classList.remove('hidden');
    } else {
      changelogEl.classList.add('hidden');
    }
  }
  $('#updateProgressWrap')?.classList.add('hidden');
  $('#updateErrorMsg')?.classList.add('hidden');
  $('#btnUpdateStart').disabled = false;
  $('#btnUpdateStart').textContent = 'Download & Install';
  dlgUpdate.showModal();
}

function _setUpdateProgress(label, pct) {
  const wrap = $('#updateProgressWrap');
  if (!wrap) return;
  wrap.classList.remove('hidden');
  $('#updateProgressLabel').textContent = label;
  $('#updateProgressFill').style.width = `${pct}%`;
  $('#updateProgressPct').textContent = `${pct}%`;
}

$('#updateBadge')?.addEventListener('click', showUpdateDialog);

$('#btnUpdateCancel')?.addEventListener('click', () => {
  dlgUpdate?.close();
  clearInterval(_updatePollingTimer);
});

$('#btnUpdateClose')?.addEventListener('click', () => {
  clearInterval(_updatePollingTimer);
});

$('#btnUpdateStart')?.addEventListener('click', async () => {
  const startBtn = $('#btnUpdateStart');
  const cancelBtn = $('#btnUpdateCancel');
  const errEl = $('#updateErrorMsg');
  errEl?.classList.add('hidden');
  startBtn.disabled = true;
  startBtn.textContent = 'Starting…';
  cancelBtn.disabled = true;
  $('#btnUpdateClose').disabled = true;

  try {
    await api('/api/update/apply', { method: 'POST', body: '{}' });
  } catch (err) {
    errEl.textContent = err.message || String(err);
    errEl.classList.remove('hidden');
    startBtn.disabled = false;
    startBtn.textContent = 'Download & Install';
    cancelBtn.disabled = false;
    $('#btnUpdateClose').disabled = false;
    return;
  }

  // Poll progress until restarting or error
  let _netErrCount = 0;
  let _sawInstalling = false;
  const _updStart = Date.now();
  _updatePollingTimer = setInterval(async () => {
    try {
      const prog = await api('/api/update/progress');
      _netErrCount = 0;
      if (prog.status === 'stopping') {
        _setUpdateProgress('Stopping the multiplex…', 0);
      } else if (prog.status === 'downloading') {
        const sec = Math.round((Date.now() - _updStart) / 1000);
        // Docker: the host downloads the image, no percentage (0 %): show the time spent instead
        _setUpdateProgress(prog.progress ? `Downloading… (${prog.progress}%)` : `Downloading… (${sec >= 60 ? Math.floor(sec / 60) + ' min ' : ''}${sec % 60} s)`, prog.progress);
      } else if (prog.status === 'installing') {
        _sawInstalling = true;
        _setUpdateProgress('Installing…', 100);
      } else if (prog.status === 'idle' && _sawInstalling) {
        // New server already up — restart was fast
        clearInterval(_updatePollingTimer);
        dlgUpdate?.close(); _updateInfo = null; refresh();
      } else if (prog.status === 'restarting') {
        _setUpdateProgress('Restarting service…', 100);
        clearInterval(_updatePollingTimer);
        // Wait for service to come back
        setTimeout(() => {
          dlgUpdate?.close();
          _updateInfo = null;
          refresh();
        }, 6000);
      } else if (prog.status === 'error') {
        clearInterval(_updatePollingTimer);
        errEl.textContent = prog.error || 'Unknown error';
        errEl.classList.remove('hidden');
        startBtn.disabled = false;
        startBtn.textContent = 'Retry';
        cancelBtn.disabled = false;
        $('#btnUpdateClose').disabled = false;
      }
    } catch (_) {
      // Server went down during install — treat as restart
      if (++_netErrCount >= 2) {
        clearInterval(_updatePollingTimer);
        _setUpdateProgress('Restarting service…', 100);
        setTimeout(() => { dlgUpdate?.close(); _updateInfo = null; refresh(); }, 6000);
      }
    }
  }, 800);
});

$('#btnStart').addEventListener('click', start);
$('#btnStop').addEventListener('click', stop);
$('#btnLogs').addEventListener('click', showLogs);
const btnDablin = $('#btnDablin');
if (btnDablin) {
  btnDablin.addEventListener('click', startDablin);

  const h = window.location.hostname;
  const isLocal = (h === 'localhost' || h === '127.0.0.1' || h === '::1');

  if (!isLocal) {
    btnDablin.title = 'Local only';
    btnDablin.classList.add('local-only');
  } else {
    btnDablin.title = '';
    btnDablin.classList.remove('local-only');
  }
}

$('#btnAdd').addEventListener('click', () => openDialogFor(null));
$('#svcSearch')?.addEventListener('input', (e) => { VIEW.q = e.target.value; render(); });
$('#svcSearch')?.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; VIEW.q = ''; render(); e.target.blur(); } });
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.querySelector('dialog[open]') || e.target.closest?.('input, select, textarea, [contenteditable]')) return;
  e.preventDefault();
  $('#svcSearch')?.focus();
});
// Escape deselects the row (the arrows scroll the page again)
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !selectedServiceId) return;
  if (document.querySelector('dialog[open]') || e.target.closest?.('input, select, textarea, [contenteditable]')) return;
  selectedServiceId = null;
  render();
});

// Selected row moved with the ↑ / ↓ keys (one place per press), same rules as drag & drop:
// box '↑↓ move' ticked, table in multiplex order, no search (ON AIR: the new order waits for the restart)
let reorderBusy = false;
document.addEventListener('keydown', async (e) => {
  if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  if (document.querySelector('dialog[open]') || e.target.closest?.('input, select, textarea, [contenteditable]')) return;
  if (!VIEW.arrows) return;   // box '↑↓ move' unticked: the arrows scroll the page
  await moveSelectedService(e.key === 'ArrowUp' ? -1 : 1, e);
});
// also the ▲ ▼ buttons of the toolbar (phones)
async function moveSelectedService(delta, e = null) {
  if (!selectedServiceId || !STATE?.preset) return;
  if (VIEW.sort !== 'order' || VIEW.q.trim() !== '') return;
  const order = [...STATE.preset.services].sort((a, b) => plannedOrderOf(a) - plannedOrderOf(b)).map((s) => s.id);
  const i = order.indexOf(selectedServiceId);
  if (i < 0) return;
  e?.preventDefault();   // the selected row moves instead of the page scrolling
  const j = i + delta;
  if (j < 0 || j >= order.length || reorderBusy) return;
  [order[i], order[j]] = [order[j], order[i]];
  reorderBusy = true;   // until the refresh is done: a press in between would start from the old order
  try {
    await api('/api/services/reorder', { method: 'POST', body: JSON.stringify({ order }) });
  } catch { /* refresh restores the saved order */ }
  try { await refresh(); } finally { reorderBusy = false; }
  svcTableBody.querySelector(`tr[data-service-id="${CSS.escape(selectedServiceId)}"]`)?.scrollIntoView({ block: 'nearest' });
}
$('#btnMoveUp')?.addEventListener('click', () => moveSelectedService(-1));
$('#btnMoveDown')?.addEventListener('click', () => moveSelectedService(1));

svcTableBody.addEventListener('dblclick', (e) => {
  if (e.target.closest('button, .sls-thumb')) return;
  const row = e.target.closest('tr[data-service-id]');
  const svc = row && STATE?.preset.services.find((s) => s.id === row.dataset.serviceId);
  if (svc) openDialogFor(svc);
});
$('#ioMenu')?.addEventListener('click', (e) => { if (e.target.closest('.menu-list button')) $('#ioMenu').open = false; });
document.addEventListener('click', (e) => { const m = $('#ioMenu'); if (m?.open && !m.contains(e.target)) m.open = false; });
if ($('#svcSort')) $('#svcSort').value = VIEW.sort;
$('#svcSort')?.addEventListener('change', (e) => { VIEW.sort = e.target.value; saveView(); render(); });
function syncViewButtons() {
  document.querySelectorAll('.seg-btn[data-view]').forEach((b) => {
    const on = (b.dataset.view === 'compact') === VIEW.compact;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
syncViewButtons();
if ($('#svcArrowMove')) $('#svcArrowMove').checked = Boolean(VIEW.arrows);
$('#svcArrowMove')?.addEventListener('change', (e) => { VIEW.arrows = e.target.checked; saveView(); e.target.blur(); });   // blur: ↑ / ↓ go to the table, not the box
document.querySelectorAll('.seg-btn[data-view]').forEach((b) => b.addEventListener('click', () => {
  VIEW.compact = b.dataset.view === 'compact';
  syncViewButtons(); saveView(); render();
}));

document.querySelectorAll('.logs-tabs .tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const wasErrors = activeLogTab === 'errors';
    activeLogTab = btn.dataset.logtab || 'all';
    if (wasErrors !== (activeLogTab === 'errors')) _resetLogContent();   // other file (events.log ↔ dabweb.log)
    else renderLogs();
  });
});

$('#chkRawOutput')?.addEventListener('change', async (e) => {
  showRawOutput = e.target.checked;
  await _resetLogContent();
});
$('#logsPre')?.addEventListener('scroll', (e) => {
  const el = e.target;
  _logFollow = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
});
$('#logSearch')?.addEventListener('input', () => renderLogs());
$('#logSearch')?.addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.target.value) { e.preventDefault(); e.target.value = ''; renderLogs(); } });

$('#selLogService')?.addEventListener('change', (e) => {
  activeServiceFilter = e.target.value;
  e.target.blur();   // focus = list open (log refresh paused): released once a service is picked
  renderLogs();
});
$('#selLogService')?.addEventListener('focus', () => { _logSelFocusAt = Date.now(); });
$('#selLogService')?.addEventListener('blur', () => renderLogs());

$('#btnDownloadLogs')?.addEventListener('click', () => {
  window.open('/api/logs/download', '_blank');
});

$('#btnClearLogs')?.addEventListener('click', async () => {
  if (!confirm('Clear all logs?')) return;
  try {
    await api('/api/logs', { method: 'DELETE' });
    await _resetLogContent();   // the old text no longer stays on screen
  } catch (err) {
    alert(err.message || String(err));
  }
});

['f_bitrate', 'f_prot'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('change', updateCuPreview);
});

$('#f_src')?.addEventListener('change', updateSourceVisibility);
// new service: ZMQ / EDI direct input → 40 / 20 (the remote encoder sets the pace), web stream → 80 / 40;
// only while the fields still hold the other default (a value typed by the user is kept)
$('#f_src')?.addEventListener('change', () => {
  if (editingId !== null) return;
  const direct = ['ZMQ', 'EDI'].includes($('#f_src').value);
  const [b, p] = [$('#f_zbuf').value, $('#f_zpre').value];
  if (direct && b === '80' && p === '40') { $('#f_zbuf').value = 40; $('#f_zpre').value = 20; }
  else if (!direct && b === '40' && p === '20') { $('#f_zbuf').value = 80; $('#f_zpre').value = 40; }
  if ($('#f_bufsel').value !== 'custom') syncBufSel();
  updateMetaSummaries();
});

// Sync direct-mode bitrate/prot selects → canonical selects (submit always reads f_bitrate/f_prot)
// Live "mux restart required" banner (bubbling: runs after field-specific handlers such as direct→f_bitrate sync)
$('#svcForm')?.addEventListener('input', updateRestartWarn);
$('#svcForm')?.addEventListener('change', updateRestartWarn);

$('#f_direct_bitrate')?.addEventListener('change', () => {
  const el = $('#f_bitrate');
  if (el) el.value = $('#f_direct_bitrate').value;
  updateCuPreview();
  updateMetaSummaries();
});
$('#f_direct_prot')?.addEventListener('change', () => {
  const el = $('#f_prot');
  if (el) el.value = $('#f_direct_prot').value;
  updateCuPreview();
  updateMetaSummaries();
});

$('#f_codec')?.addEventListener('change', () => {
  const codec = $('#f_codec').value;
  const chSel = $('#f_ch');
  if (codec === 'HE-AAC v2 (PS)') {
    chSel.value = '2';
    chSel.disabled = true;
  } else {
    chSel.disabled = false;
  }
});

$('#m_txmode')?.addEventListener('change', updateTxModeVisibility);
$('#f_meta_mode')?.addEventListener('change', updateMetaModeVisibility);
$('#f_cover_lookup')?.addEventListener('change', updateMetaModeVisibility);

// Unsaved changes: Cancel / ✕ / Escape ask before closing the service dialog
let svcSnapshot = new Map();
const svcFields = () => [...$('#svcForm').querySelectorAll('input[id], select[id], textarea[id]')].filter((e) => e.type !== 'file');
const svcFieldValue = (e) => (e.type === 'checkbox' ? String(e.checked) : e.value);
function snapshotSvcForm(ids) {
  for (const e of svcFields()) if (!ids || ids.includes(e.id)) svcSnapshot.set(e.id, svcFieldValue(e));
}
function svcFormChanged() {
  return svcFields().some((e) => svcSnapshot.has(e.id) && svcSnapshot.get(e.id) !== svcFieldValue(e));
}
function confirmDiscardSvc() {
  return !svcFormChanged() || confirm('Discard the unsaved changes?');
}
document.querySelectorAll('[data-action="svc-cancel"]').forEach((btn) => {
  btn.addEventListener('click', () => { if (confirmDiscardSvc()) dlg.close(); });
});
dlg.addEventListener('cancel', (e) => { if (!confirmDiscardSvc()) e.preventDefault(); });
document.querySelectorAll('[data-action="mux-cancel"]').forEach((btn) => {
  btn.addEventListener('click', () => dlgMux.close());
});

// service tabs + wizard buttons
document.querySelectorAll('#dlgService .tab').forEach((b) => {
  b.addEventListener('click', () => setActiveTab(b.dataset.tab));
});

$('#btnPrev').addEventListener('click', () => {
  const i = TAB_ORDER.indexOf(activeTab);
  if (i > 0) setActiveTab(TAB_ORDER[i - 1]);
});
$('#btnNext').addEventListener('click', () => {
  const i = TAB_ORDER.indexOf(activeTab);
  if (i < TAB_ORDER.length - 1) setActiveTab(TAB_ORDER[i + 1]);
});

$('#btnSwap').addEventListener('click', () => {
  const a = $('#f_uri').value;
  const b = $('#f_backup').value;
  $('#f_uri').value = b;
  $('#f_backup').value = a;
  updateRestartWarn();
});

// Adding a backup stream to a service that had none: 'Switch to backup on failure' goes to Yes
// (with No the backup is never used). Only on the empty → filled transition: a No chosen
// while a backup is already there is kept.
function backupAddedFailoverOn() {
  const el = $('#f_backup');
  const has = el.value.trim() !== '';
  if (has && !el.dataset.had && $('#f_switch').value === '0') {
    $('#f_switch').value = '1';
    showToast('Backup stream added: "Switch to backup on failure" set to Yes', 'info');
  }
  el.dataset.had = has ? '1' : '';
}
$('#f_backup').addEventListener('input', backupAddedFailoverOn);

// ON AIR: restart only this service's encoder, on its saved main or backup stream (the mux keeps running)
async function restartOnStream(svc, stream) {
  if (stream === 'backup' && !svc.input?.backupUri) { showToast('No backup stream saved for this service', 'error'); return; }
  if (!confirm(`Restart ${svc.identity?.ps8 || svc.id} on its ${stream} stream?\nOnly this service goes off air for a few seconds. Saved settings are used (save your changes first).`)) return;
  try {
    await api(`/api/services/${encodeURIComponent(svc.id)}/restart`, { method: 'POST', body: JSON.stringify({ stream }) });
    showToast(`${svc.identity?.ps8 || svc.id}: encoder restarted on the ${stream} stream`, 'success');
    refresh();
  } catch (e) { showToast(`Restart failed: ${e.message}`, 'error'); }
}
for (const b of document.querySelectorAll('[data-restart]')) {
  b.addEventListener('click', async () => {
    const stream = b.dataset.restart;
    const svc = STATE.preset?.services?.find((s) => s.id === editingId);
    if (!svc) return;
    // the restart uses the saved URLs: a URL typed but not saved yet would be ignored
    if ($('#f_uri').value.trim() !== (svc.input?.uri || '') || $('#f_backup').value.trim() !== (svc.input?.backupUri || '')) {
      showToast('Stream URL changed but not saved: save your changes first, then restart', 'error'); return;
    }
    await restartOnStream(svc, stream);
  });
}
$('#btnSwap').addEventListener('click', backupAddedFailoverOn);

// Logo management event listeners
$('#btnUploadNewLogo')?.addEventListener('click', () => {
  fileUploadLogo.click();
});

fileUploadLogo?.addEventListener('change', () => {
  uploadAdditionalLogo();
});

async function downloadLogo(url = '') {
  if (!editingId) return alert('Save the service before downloading a logo.');
  const statusEl = $('#slsTestStatus');
  if (statusEl) statusEl.textContent = 'Downloading...';

  try {
    await api(`/api/services/${encodeURIComponent(editingId)}/logo/download`, {
      method: 'POST',
      body: JSON.stringify({ url })   // the URL of the field (empty = the saved one)
    });

    // refresh preview
    const svc = STATE.preset.services.find((s) => s.id === editingId);
    const key = svc?.pad?.fifoName || svc?.identity?.ps8 || editingId;
    const img = $('#slsImg');
    img.src = `/api/mot/${encodeURIComponent(String(key))}/logo?ts=${Date.now()}`;
    img.style.display = 'block';
    $('#slsImgWrap')?.classList.remove('no-logo');
    if (statusEl) statusEl.textContent = '✓ Downloaded';
  } catch (err) {
    if (statusEl) statusEl.textContent = 'Error';
    throw err;
  }
}

// ── Framing of an uploaded logo that is not 4:3, or see-through (dlgFraming): edge colours (done by the server, as before), soft
// background (as the generated logos) or fill (cut). Returns { dataUrl, source } to upload (source: the picture before
// framing, kept by the server to change the framing later), null = cancelled. ask: question even for a 4:3 picture.
const readDataUrl = (file) => new Promise((resolve, reject) => {
  const rd = new FileReader();
  rd.onload = () => resolve(String(rd.result || ''));
  rd.onerror = () => reject(new Error('read error'));
  rd.readAsDataURL(file);
});
// Colours of the logo: { clear: see-through edges, light: mean lightness 0-1, hue / sat of its main colour }
function logoColors(img) {
  const c = document.createElement('canvas');
  c.width = c.height = 48;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0, 48, 48);
  const d = x.getImageData(0, 0, 48, 48).data;
  const bins = Array.from({ length: 24 }, () => ({ w: 0, h: 0, s: 0 }));
  let clear = 0, edge = 0, light = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) {
    const px = (i / 4) % 48, py = Math.floor(i / 4 / 48);
    if (px === 0 || py === 0 || px === 47 || py === 47) { edge++; if (d[i + 3] < 128) clear++; }
    if (d[i + 3] < 128) continue;
    const [r, g, b] = [d[i] / 255, d[i + 1] / 255, d[i + 2] / 255];
    const max = Math.max(r, g, b), v = max - Math.min(r, g, b);
    light += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    n++;
    if (v < 0.12) continue;   // black, white, grey: no hue
    const h = (60 * (max === r ? ((g - b) / v) % 6 : max === g ? (b - r) / v + 2 : (r - g) / v + 4) + 360) % 360;
    const q = bins[Math.floor(h / 15) % 24];
    q.w += v; q.h += h * v; q.s += v * v / max;
  }
  const best = bins.reduce((a, q) => (q.w > a.w ? q : a));
  const coloured = best.w > n * 0.01;
  return { clear: clear > edge / 4, light: n ? light / n : 1, hue: coloured ? best.h / best.w : 225, sat: coloured ? Math.min(0.75, Math.max(0.35, best.s / best.w)) : 0.12 };
}
function frameLogo(img, mode) {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 240;
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  const w = img.naturalWidth, h = img.naturalHeight;
  if (mode === 'fill') {
    const k = Math.max(320 / w, 240 / h);
    x.fillStyle = '#fff';   // see-through logo
    x.fillRect(0, 0, 320, 240);
    x.drawImage(img, (320 - w * k) / 2, (240 - h * k) / 2, w * k, h * k);
    return c.toDataURL('image/jpeg', 0.92);
  }
  const q = logoColors(img);
  const hsl = (dh, l) => `hsl(${Math.round(q.hue + dh + 360) % 360}, ${Math.round(q.sat * 100)}%, ${l}%)`;
  const turn = q.hue < 60 || q.hue > 300 ? -25 : 28;
  // a see-through dark logo needs a light background, any other one the coloured background of the generated logos
  const pale = q.clear && q.light < 0.5;
  if (pale) softBackground(x, hsl(0, 95), hsl(turn, 82), '0,0,0');
  else softBackground(x, hsl(0, 38), hsl(turn, 22));
  const k = Math.min(280 / w, 204 / h), lw = w * k, lh = h * k, lx = (320 - lw) / 2, ly = (240 - lh) / 2;
  x.shadowColor = `rgba(0,0,0,${pale ? 0.18 : 0.35})`;
  x.shadowBlur = 14;
  x.shadowOffsetY = 3;
  if (q.clear) x.drawImage(img, lx, ly, lw, lh);
  else {   // picture with its own background: a card with round corners
    x.fillStyle = '#fff';
    const path = new Path2D();
    const rad = 14;
    path.moveTo(lx + rad, ly);
    path.arcTo(lx + lw, ly, lx + lw, ly + lh, rad);
    path.arcTo(lx + lw, ly + lh, lx, ly + lh, rad);
    path.arcTo(lx, ly + lh, lx, ly, rad);
    path.arcTo(lx, ly, lx + lw, ly, rad);
    path.closePath();
    x.fill(path);
    x.shadowColor = 'transparent';
    x.clip(path);
    x.drawImage(img, lx, ly, lw, lh);
  }
  return c.toDataURL('image/jpeg', 0.92);
}
async function chooseFraming(file, ask = false) {
  let dataUrl = await readDataUrl(file);
  const img = new Image();
  img.src = dataUrl;
  try { await img.decode(); } catch { return { dataUrl }; }   // not readable here: the server says why
  const w = img.naturalWidth, h = img.naturalHeight;
  if (dataUrl.length > 1400000) {   // the server takes 2 MB: reduced here (a slide is 320x240)
    const k = Math.min(1, 800 / Math.max(w, h)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    dataUrl = c.toDataURL(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.92);
  }
  if (!ask && Math.abs(w / h - 4 / 3) < 0.02 && !logoColors(img).clear) return { dataUrl };   // already the format of a slide
  const out = { soft: frameLogo(img, 'soft'), fill: frameLogo(img, 'fill') };
  const edge = await api('/api/slides/preview', { method: 'POST', body: JSON.stringify({ dataUrl }) });
  const dlgF = $('#dlgFraming');
  dlgF.querySelectorAll('.framing-opt').forEach((b) => { b.querySelector('img').src = b.value === 'edge' ? edge.dataUrl : out[b.value]; });
  dlgF.returnValue = '';
  dlgF.showModal();
  const choice = await new Promise((resolve) => dlgF.addEventListener('close', () => resolve(dlgF.returnValue), { once: true }));
  if (choice === 'edge') return { dataUrl };
  return out[choice] ? { dataUrl: out[choice], source: dataUrl } : null;
}
// Logo already loaded: framing chosen again from the picture it was made from, or, when it was not kept (logo loaded
// before 2.2), from the slide itself without the bands added around the logo
async function sourceOfLogo(key, name) {
  const res = await fetch(`/api/mot/${key}/logo-source/${encodeURIComponent(name)}`);
  if (res.ok) return res.blob();
  const slide = await fetch(`/api/mot/${key}/slide/${encodeURIComponent(name)}?t=${Date.now()}`);
  if (!slide.ok) throw new Error('No logos found. Click "Upload Logo" to add one.');
  return withoutBands(await slide.blob());
}
// Bands made by the conversion: every row (side bands) or column (top / bottom) keeps one colour from the border to the
// logo, black or the edge colour of the logo. Same width on both sides, at most that of a square logo at the sides.
async function withoutBands(blob) {
  const img = new Image();
  img.src = URL.createObjectURL(blob);
  try { await img.decode(); } finally { URL.revokeObjectURL(img.src); }
  const W = img.naturalWidth, H = img.naturalHeight;
  if (W !== 320 || H !== 240) return blob;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, W, H).data;
  // length of the band from one border: lines whose pixels all look like the ones at the border (JPEG noise: 14)
  const band = (len, across, at) => {
    for (let i = 1; i <= len; i++) {
      let off = 0;
      for (let j = 0; j < across; j++) {
        const a = at(i, j) * 4, b = at(1, j) * 4;
        if (Math.max(Math.abs(d[a] - d[b]), Math.abs(d[a + 1] - d[b + 1]), Math.abs(d[a + 2] - d[b + 2])) > 14) off++;
      }
      if (off > across * 0.02) return i < 8 ? 0 : i + 5;   // the logo starts here: + the pixels blended with the band
    }
    return len;   // no visible limit (plain background)
  };
  const side = Math.min(band(40, H, (i, j) => j * W + i), band(40, H, (i, j) => j * W + W - 1 - i));
  const top = side >= 8 ? 0 : Math.min(band(90, W, (i, j) => i * W + j), band(90, W, (i, j) => (H - 1 - i) * W + j));
  const sx = side >= 8 ? side : 0, sy = top >= 8 ? top : 0;   // a band under 8 px is left as it is
  if (!sx && !sy) return blob;
  const o = document.createElement('canvas');
  o.width = W - 2 * sx; o.height = H - 2 * sy;
  o.getContext('2d').drawImage(img, -sx, -sy);
  return new Promise((resolve) => o.toBlob((b) => resolve(b || blob), 'image/png'));
}
let _logoFrame = '';   // main logo of the open service: 'slide' | 'url' (picture address) | ''
async function syncLogoFrame() {
  const wrap = $('#slsImgWrap'), forId = editingId;
  const svc = forId ? STATE?.preset?.services?.find((s) => s.id === forId) : null;
  let kind = '';
  if (svc && !wrap.classList.contains('no-logo')) {
    if (/^https?:/i.test($('#f_sls_url').value.trim())) kind = 'url';
    else {
      try { const i = await api(`/api/mot/${logoKeyOf(svc)}/auto-logo`); kind = i.auto ? '' : i.logo ? 'slide' : ''; } catch { /* not clickable */ }
      if (editingId !== forId) return;
    }
  }
  _logoFrame = kind;
  wrap.classList.toggle('can-frame', Boolean(kind));
  wrap.title = kind ? 'Click to change the framing of this logo' : '';
  if (kind) { wrap.tabIndex = 0; wrap.setAttribute('role', 'button'); } else { wrap.removeAttribute('tabindex'); wrap.removeAttribute('role'); }
}
async function reframeMainLogo() {
  const forId = editingId, svc = STATE?.preset?.services?.find((s) => s.id === forId);
  if (!svc || !_logoFrame) return;
  let blob;
  if (_logoFrame === 'url') {
    const t = await api('/api/metadata/test/sls', { method: 'POST', body: JSON.stringify({ url: $('#f_sls_url').value.trim() }) });
    if (!/^data:image\//i.test(t?.dataUrl || '')) throw new Error('This picture could not be read from its address: upload it as a file.');
    blob = await (await fetch(t.dataUrl)).blob();
  } else blob = await sourceOfLogo(logoKeyOf(svc), 'logo.jpg');
  const pic = await chooseFraming(blob, true);
  if (pic && editingId === forId) await sendMainLogo(pic);
}

async function uploadLogo() {
  if (!editingId) return alert('Save the service before uploading a logo.');
  const file = $('#f_logo')?.files?.[0];
  if (!file) return;

  const forId = editingId;
  $('#f_logo').value = '';   // the same file can be chosen again with another framing
  const pic = await chooseFraming(file);
  if (pic && editingId === forId) await sendMainLogo(pic);
}
async function sendMainLogo(pic) {
  const statusEl = $('#slsTestStatus');
  if (statusEl) statusEl.textContent = 'Upload...';

  try {
    await api(`/api/services/${encodeURIComponent(editingId)}/logo/upload`, {
      method: 'POST',
      body: JSON.stringify(pic)
    });

    // refresh preview
    const svc = STATE.preset.services.find((s) => s.id === editingId);
    const key = svc?.pad?.fifoName || svc?.identity?.ps8 || editingId;
    const img = $('#slsImg');
    img.src = `/api/mot/${encodeURIComponent(String(key))}/logo?ts=${Date.now()}`;
    img.style.display = 'block';
    $('#slsImgWrap')?.classList.remove('no-logo');
    if (statusEl) statusEl.textContent = '✓ Uploaded';
    dropLogoUrl();   // the uploaded picture is the logo now: the old Picture URL would bring the old logo back
  } catch (err) {
    if (statusEl) statusEl.textContent = 'Error';
    throw err;
  }
}

// Extra logos (logo_N.jpg, 'Manage logos') beside Clear: Clear removes only the main logo, the others stay in the slideshow
async function updateOtherLogos() {
  const el = $('#slsOtherLogos');
  if (!el) return;
  const svc = editingId ? STATE?.preset?.services?.find((s) => s.id === editingId) : null;
  if (!svc) { el.textContent = ''; return; }
  const forId = editingId;
  let n = 0;
  try {
    const key = String(svc.pad?.fifoName || svc.identity?.ps8 || svc.id);
    const files = await api(`/api/mot/${encodeURIComponent(key)}/slides`);
    n = (Array.isArray(files) ? files : []).filter((f) => /^logo_\d+\.jpg$/i.test(f)).length;
  } catch { /* no slide dir yet */ }
  if (editingId !== forId) return;   // another service opened meanwhile
  el.textContent = n ? `+ ${n} other logo${n > 1 ? 's' : ''} in the slideshow` : '';
  el.title = n ? 'Clear removes only the main logo: the other logos stay in the slideshow (on air). Delete them in Manage logos.' : '';
}

// ── Generated logo: station name (PS8) in white on a colour taken from the PI, drawn here (no font needed on the
// server) and saved as the service logo (server: autoLogo.js). Colours dark enough for white text (contrast ≥ 4.5).
const AUTO_LOGO_COLORS = ['#1d4ed8', '#b91c1c', '#15803d', '#7e22ce', '#b45309', '#0f766e', '#be185d', '#4338ca', '#4d7c0f', '#0369a1', '#c2410c', '#86198f', '#475569'];
const logoKeyOf = (svc) => encodeURIComponent(String(svc.pad?.fifoName || svc.identity?.ps8 || svc.id));
// End of the background gradient: darker, hue turned towards purple (never brown: reds and oranges turn the other way)
function autoLogoShade(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b), l = max - d / 2;
  if (d < 0.02) return `hsl(230, 12%, ${Math.round(l * 70)}%)`;   // grey
  const h = 60 * (max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
  const warm = h < 60 || h > 300;
  return `hsl(${Math.round(h + (warm ? -25 : 28) + 360) % 360}, ${Math.round(d / (1 - Math.abs(2 * l - 1)) * 80)}%, ${Math.round(l * 70)}%)`;
}
// The colour fading to a darker neighbour, light from the top left, radio waves from a corner
function softBackground(x, from, to, wave = '255,255,255') {
  const g = x.createLinearGradient(0, 0, 320, 240);
  g.addColorStop(0, from);
  g.addColorStop(1, to);
  x.fillStyle = g;
  x.fillRect(0, 0, 320, 240);
  const light = x.createRadialGradient(60, 20, 0, 60, 20, 230);
  light.addColorStop(0, 'rgba(255,255,255,0.08)');
  light.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = light;
  x.fillRect(0, 0, 320, 240);
  x.lineWidth = 16;
  for (let i = 1; i <= 5; i++) {
    x.strokeStyle = `rgba(${wave},${0.085 - 0.011 * i})`;
    x.beginPath();
    x.arc(320, 240, i * 48, 0, 2 * Math.PI);
    x.stroke();
  }
}
function drawAutoLogo(name, color) {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 240;
  const x = c.getContext('2d');
  softBackground(x, color, autoLogoShade(color));
  const font = (px) => `bold ${px}px "Helvetica Neue", Arial, "Liberation Sans", "DejaVu Sans", sans-serif`;
  // one line, or two when the name has a space and gets bigger letters that way
  const fit = (lines) => {
    let px = lines.length > 1 ? 80 : 92;
    for (; px > 20; px -= 2) { x.font = font(px); if (Math.max(...lines.map((l) => x.measureText(l).width)) <= 264) break; }
    return { lines, px };
  };
  const cut = name.lastIndexOf(' ');
  const one = fit([name]), two = cut > 0 ? fit([name.slice(0, cut).trim(), name.slice(cut + 1)]) : null;
  const { lines, px } = two && two.px > one.px ? two : one;
  x.font = font(px);
  x.fillStyle = '#fff';
  x.shadowColor = 'rgba(0,0,0,0.28)';
  x.shadowBlur = 10;
  x.shadowOffsetY = 2;
  x.textAlign = 'center';
  x.textBaseline = 'alphabetic';
  // centred on the letters really drawn (accents, descenders)
  const step = px * 1.08, m = lines.map((l) => x.measureText(l));
  const top = -m[0].actualBoundingBoxAscent, bottom = (lines.length - 1) * step + m[m.length - 1].actualBoundingBoxDescent;
  lines.forEach((l, k) => x.fillText(l, 160, 120 - (top + bottom) / 2 + k * step));
  return c.toDataURL('image/jpeg', 0.82);   // 5-9 kB: sent in a few seconds
}
// when: 'missing' = only a service without logo, 'renamed' = only a generated logo showing another name,
// 'button' = asked by the user (generated logo already there: next colour)
async function makeAutoLogo(svc, when) {
  const name = String(svc?.identity?.ps8 || '').trim();
  if (!name || (when !== 'button' && plDirect(svc))) return false;   // ZMQ / EDI direct: slides come from the external encoder
  const url = `/api/mot/${logoKeyOf(svc)}/auto-logo`;
  const now = await api(url);
  if (when === 'missing' && now.logo) return false;
  if (when === 'renamed' && (!now.auto || now.ps8 === name)) return false;
  if (when === 'button' && now.logo && !now.auto && !confirm('Replace the main logo of this service with a generated one?')) return false;
  const n = AUTO_LOGO_COLORS.length;
  const color = now.auto ? (now.color + (when === 'button' ? 1 : 0)) % n : (parseInt(String(svc.identity?.pi || svc.id).replace(/^0x/i, ''), 16) || 0) % n;
  await api(url, { method: 'POST', body: JSON.stringify({ dataUrl: drawAutoLogo(name, AUTO_LOGO_COLORS[color]), ps8: name, color, replace: when === 'button' }) });
  return true;
}
// After a save: never fails it (the service is saved, its logo can be made with the button)
async function autoLogoAfterSave(svc, when) {
  try { if (svc && await makeAutoLogo(svc, when)) await _forceRefreshSlides(svc.id); } catch (e) { console.warn('generated logo:', e); }
}
async function autoLogoButton() {
  const svc = editingId ? STATE?.preset?.services?.find((s) => s.id === editingId) : null;
  if (!svc) return alert('Save the service first: a logo with its name is then made by itself.');
  if (!await makeAutoLogo(svc, 'button')) return;
  const img = $('#slsImg');
  img.src = `/api/mot/${logoKeyOf(svc)}/logo?ts=${Date.now()}`;
  img.style.display = 'block';
  $('#slsImgWrap')?.classList.remove('no-logo');
  dropLogoUrl();
  updateOtherLogos();
  await _forceRefreshSlides(svc.id);
}

async function clearLogo() {
  if (!editingId) return;
  const key = (STATE.preset.services.find((s) => s.id === editingId)?.pad?.fifoName ||
    STATE.preset.services.find((s) => s.id === editingId)?.identity?.ps8 || editingId);
  await api(`/api/mot/${encodeURIComponent(String(key))}/logo`, { method: 'DELETE', body: '{}' });
  const img = $('#slsImg');
  img.removeAttribute('src');
  img.style.display = 'none';
  $('#slsImgWrap')?.classList.add('no-logo');
  syncLogoFrame();
  updateOtherLogos();
  dropLogoUrl();
}
// Upload / Clear replace the logo file; a Picture URL left in the form was saved with OK and its old logo
// came back (shown again in this form, downloaded again at the next Start in Stream / File / XML modes)
function dropLogoUrl() {
  const f = $('#f_sls_url');
  if (!f?.value.trim()) return;
  f.value = '';
  const hint = $('#slsHint');
  if (hint) hint.textContent = 'Picture URL cleared — press OK to save';
  updateMetaSummaries();
}


$('#slsImg').addEventListener('load', syncLogoFrame);
$('#slsImg').addEventListener('error', syncLogoFrame);
$('#slsImgWrap').addEventListener('click', () => reframeMainLogo().catch((e) => alert(e.message || String(e))));
$('#slsImgWrap').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } });
$('#btnAutoLogo').addEventListener('click', () => autoLogoButton().catch((e) => alert(e.message || String(e))));
$('#btnClearLogo').addEventListener('click', () => clearLogo().catch((e) => alert(e.message || String(e))));
$('#btnManageLogos')?.addEventListener('click', () => {
  if (editingId) {
    openLogosDialog(editingId);
  }
});
// Auto-upload when file is selected
$('#f_logo').addEventListener('change', () => {
  if ($('#f_logo')?.files?.[0]) {
    uploadLogo().catch((e) => alert(e.message || String(e)));
  }
});


async function testSlsUrl() {
  const statusEl = $('#slsTestStatus');
  if (statusEl) statusEl.textContent = 'Test...';
  const url = $('#f_sls_url').value.trim();
  if (!url) {
    if (statusEl) statusEl.textContent = 'URL manquante';
    return;
  }
  try {
    const res = await api('/api/metadata/test/sls', {
      method: 'POST',
      body: JSON.stringify({ url })
    });
    if (statusEl) statusEl.textContent = res?.ok ? 'OK' : (res?.error || 'Failed');
    // too large for the preview (500 KB) but the logo download takes up to 5 MB and reduces it: apply anyway
    if (!res?.ok) return /too large/i.test(res?.error || '') ? 'noPreview' : false;
    if (res?.dataUrl) {
      const img = $('#slsImg');
      const hint = $('#slsHint');
      if (img) {
        img.src = res.dataUrl;
        img.style.display = 'block';
        $('#slsImgWrap')?.classList.remove('no-logo');
      }
      if (hint) hint.textContent = 'SLS via URL';
    }
    return true;
  } catch (err) {
    if (statusEl) statusEl.textContent = 'Error';
    alert(err.message || String(err));
    return false;
  }
}

// 'Test & apply': shows the picture of the URL field, then makes it the service logo at once
// (a new service has no logo folder yet: its logo is downloaded when the service is saved)
async function testAndApplySls() {
  const tested = await testSlsUrl();
  if (!tested) return;
  const statusEl = $('#slsTestStatus');
  if (!editingId) { if (statusEl) statusEl.textContent = `${tested === 'noPreview' ? 'Large picture, no preview' : 'OK'} — set as the logo when the service is saved`; return; }
  await downloadLogo($('#f_sls_url').value.trim());
}
$('#btnTestSls').addEventListener('click', () => testAndApplySls().catch((e) => alert(e.message || String(e))));

// 'Label: value' of the JSON test results: label in the status colour, value (from the API) in white
const jsonPart = (label, value) => `${label}: <span class="json-val">${esc(value)}</span>`;
// 'Detect keys': the server reads the JSON and suggests the keys; they are filled in (not saved)
$('#btnDetectJson')?.addEventListener('click', async () => {
  const statusEl = $('#jsonTestStatus');
  const url = $('#f_json_url').value.trim();
  statusEl.className = 'json-status';
  if (!url) { statusEl.textContent = 'JSON URL required'; return; }
  statusEl.textContent = 'Reading the JSON…';
  try {
    const r = await api('/api/metadata/detect/json', { method: 'POST', body: JSON.stringify({ url }) });
    if (!r?.ok) { statusEl.className = 'json-status err'; statusEl.textContent = `⚠ ${r?.error || 'Failed'}`; return; }
    // fill in (even an unchanged value flashes green, so it is visible that the field was checked);
    // a key not found leaves artist / title as they are, and empties the cover key
    const set = (id, v, clearIfMissing = false) => {
      const el = $(id);
      if (!v && !clearIfMissing) return;
      if (el.value !== (v || '')) { el.value = v || ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
      el.classList.remove('just-filled'); void el.offsetWidth; el.classList.add('just-filled');
      setTimeout(() => el.classList.remove('just-filled'), 2000);
    };
    set('#f_json_artist', r.artistKey);
    set('#f_json_title', r.titleKey);
    set('#f_json_sls', r.slsKey, true);
    const found = [r.artistKey && jsonPart('Artist', r.artist), r.titleKey && jsonPart('Title', r.title), r.slsKey && jsonPart('Cover', 'found')].filter(Boolean);
    const missing = [!r.artistKey && 'artist', !r.titleKey && 'title', !r.slsKey && 'cover'].filter(Boolean);
    statusEl.className = found.length ? 'json-status ok' : 'json-status err';
    statusEl.innerHTML = (found.length ? `✓ ${found.join(' | ')}` : '⚠ No artist / title / cover key found')
      + (missing.length && found.length ? ` · not found: ${missing.join(', ')}` : '') + (found.length ? ' — check, then Validate or OK' : '');
  } catch (err) {
    statusEl.textContent = `⚠ ${err.message || err}`;
  }
});
$('#btnTestJson')?.addEventListener('click', async () => {
  const statusEl = $('#jsonTestStatus');
  const url = $('#f_json_url').value.trim();
  if (statusEl) statusEl.className = 'json-status';
  if (!url) { if (statusEl) statusEl.textContent = 'JSON URL required'; return; }
  if (statusEl) statusEl.textContent = 'Test...';
  try {
    const res = await api('/api/metadata/test/json', {
      method: 'POST',
      body: JSON.stringify({
        url,
        artistKey: $('#f_json_artist').value.trim() || 'artist',
        titleKey: $('#f_json_title').value.trim() || 'title',
        slsKey: $('#f_json_sls').value.trim() || 'slide'
      })
    });
    if (res?.ok) {
      const parts = [];
      if (res.artist) parts.push(jsonPart('Artist', res.artist));
      if (res.title) parts.push(jsonPart('Title', res.title));
      if (res.coverUrl) parts.push(jsonPart('Cover', 'OK'));
      statusEl.className = `json-status ${res.artist || res.title ? 'ok' : 'err'}`;
      statusEl.innerHTML = parts.length ? `✓ ${parts.join(' | ')}` : '⚠ Nothing found with these keys';
    } else {
      statusEl.className = 'json-status err';
      statusEl.textContent = `⚠ ${res?.error || 'Failed'}`;
    }
  } catch (err) {
    if (statusEl) { statusEl.className = 'json-status err'; statusEl.textContent = '⚠ Error'; }
    alert(err.message || String(err));
  }
});

$('#btnTestCover')?.addEventListener('click', async () => {
  const statusEl = $('#jsonTestStatus');
  const previewBox = $('#coverPreviewBox');
  const previewImg = $('#coverPreviewImg');
  const previewInfo = $('#coverPreviewInfo');
  if (previewBox) previewBox.style.display = 'none';
  if (statusEl) statusEl.className = 'json-status';

  // Step 1: get cover URL from JSON
  const url = $('#f_json_url').value.trim();
  const say = (cls, txt) => { if (statusEl) { statusEl.className = `json-status ${cls}`; statusEl.textContent = txt; } };
  if (!url) { say('err', '⚠ JSON URL required'); return; }
  say('', 'Fetching JSON...');
  try {
    const jsonRes = await api('/api/metadata/test/json', {
      method: 'POST',
      body: JSON.stringify({
        url,
        artistKey: $('#f_json_artist').value.trim() || 'artist',
        titleKey: $('#f_json_title').value.trim() || 'title',
        slsKey: $('#f_json_sls').value.trim() || 'slide'
      })
    });
    if (!jsonRes?.ok) { say('err', `⚠ ${jsonRes?.error || 'JSON error'}`); return; }
    // no cover in the JSON + 'Cover from the web': the search done on air (iTunes, then Deezer)
    let webSource = '';
    if (!jsonRes.coverUrl && $('#f_cover_lookup')?.value === 'web') {
      if (!jsonRes.artist || !jsonRes.title) { say('err', '⚠ No cover in the JSON, and no artist + title to search the web'); return; }
      say('', `No cover in the JSON — searching "${jsonRes.artist} - ${jsonRes.title}" on iTunes / Deezer…`);
      const w = await api('/api/metadata/test/webcover', { method: 'POST', body: JSON.stringify({ artist: jsonRes.artist, title: jsonRes.title }) });
      if (!w.ok) { say('err', `⚠ Web search failed: ${w.error || 'error'}`); return; }
      if (!w.url) { say('err', `⚠ No cover in the JSON, none found on iTunes / Deezer for "${jsonRes.artist} - ${jsonRes.title}": logo on air`); return; }
      jsonRes.coverUrl = w.url;
      webSource = w.source === 'deezer' ? 'Deezer' : 'iTunes';
    }
    if (!jsonRes.coverUrl) { say('err', '⚠ No cover URL in the JSON with this key'); return; }
    // Step 2: test cover download via backend proxy
    say('', 'Downloading cover...');
    const slsRes = await api('/api/metadata/test/sls', {
      method: 'POST',
      body: JSON.stringify({ url: jsonRes.coverUrl })
    });
    if (slsRes?.ok && slsRes.dataUrl) {
      const kb = slsRes.bytes ? `${Math.round(slsRes.bytes / 1024)} KB` : '';
      say('ok', `✓ Cover OK ${kb} (${slsRes.contentType || 'image'})${webSource ? ` — from ${webSource} (none in the JSON)` : ''}`);
      if (previewImg) previewImg.src = slsRes.dataUrl;
      if (previewBox) previewBox.style.display = 'flex';
      if (previewInfo) previewInfo.textContent = `${jsonRes.coverUrl.slice(0, 60)}...`;
    } else {
      say('err', `⚠ Cover FAIL: ${slsRes?.error || 'download error'}`);
    }
  } catch (err) {
    say('err', '⚠ Error');
    alert(err.message || String(err));
  }
});

// 'Test cover' (Stream (ICY) + 'Cover from the web'): title the main stream sends now → search on
// iTunes / Deezer (same rules as on air) → preview. Read-only, nothing saved.
$('#btnTestWebCover')?.addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const statusEl = $('#webCoverTestStatus');
  const box = $('#webCoverPreviewBox');
  const say = (cls, txt) => { statusEl.className = `json-status ${cls}`; statusEl.textContent = txt; };
  box.style.display = 'none';
  const url = ($('#f_uri')?.value || '').trim();
  if (!url) { say('err', '⚠ Main stream URL required (Audio tab)'); return; }
  btn.disabled = true;
  try {
    say('', 'Reading the stream title…');
    const st = await api('/api/streams/test', { method: 'POST', body: JSON.stringify({ url }) });
    if (!st.title) { say('err', `⚠ ${st.ok === false ? st.message : 'The stream sends no title now'}: the logo stays on air`); return; }
    say('', `♪ ${st.title} — searching on iTunes / Deezer…`);
    const w = await api('/api/metadata/test/webcover', { method: 'POST', body: JSON.stringify({ text: st.title }) });
    if (!w.ok) { say('err', `⚠ ♪ ${st.title} — ${w.error || 'search failed'}`); return; }
    if (!w.url) { say('err', `⚠ ♪ ${st.title} — no matching cover on iTunes / Deezer: the logo stays on air`); return; }
    const img = await api('/api/metadata/test/sls', { method: 'POST', body: JSON.stringify({ url: w.url }) });
    if (!img?.ok || !img.dataUrl) { say('err', `⚠ Cover found but not downloaded: ${img?.error || 'error'}`); return; }
    say('ok', `✓ ♪ ${st.title} — cover from ${w.source === 'deezer' ? 'Deezer' : 'iTunes'}`);
    $('#webCoverPreviewImg').src = img.dataUrl;
    $('#webCoverPreviewInfo').textContent = `${w.artist} - ${w.title}`;
    box.style.display = 'flex';
  } catch (err) {
    say('err', `⚠ ${err.message || err}`);
  } finally {
    btn.disabled = false;
  }
});

// ON/OFF button: OFF = service left out of the .mux (off air). ON AIR, the change needs Stop → save → Start.
let toggleBusy = false;
// Row ON / OFF button. ON / OFF waiting for a multiplex restart: orange, shows the state to come, a click cancels it.
function toggleButtonHtml(svc) {
  const wait = pendingMuxOf(svc.id)?.enabled;
  if (wait !== undefined && STATE?.muxRunning) {
    return `<button class="btn btn-mini svc-toggle pending ${wait ? 'on' : 'off'}" data-act="toggle" data-id="${svc.id}" title="${wait ? 'ON' : 'OFF'} at the next multiplex restart — click to cancel">${wait ? 'ON' : 'OFF'}</button>`;
  }
  return `<button class="btn btn-mini svc-toggle ${svc.enabled === false ? 'off' : 'on'}" data-act="toggle" data-id="${svc.id}" title="${svc.enabled === false ? 'Service OFF (not in the multiplex) — click to put it back on air' : 'Service ON — click to take it off the multiplex'}">${svc.enabled === false ? 'OFF' : 'ON'}</button>`;
}

async function toggleService(svc, btn) {
  if (!svc || toggleBusy) return;
  if (STATE.muxRunning && pendingMuxOf(svc.id)?.enabled !== undefined) {   // orange button: cancel the waiting ON / OFF
    try { await api(`/api/mux/pending?id=${encodeURIComponent(svc.id)}&field=enabled`, { method: 'DELETE' }); } catch (err) { showToast(err.message || String(err)); }
    await refresh();
    return;
  }
  const turnOn = svc.enabled === false;
  const name = svc.identity?.ps8 || svc.id;
  const othersOn = STATE.preset.services.filter((s) => s.id !== svc.id && (STATE.muxRunning ? plannedOn(s) : s.enabled !== false)).length;
  if (!turnOn && STATE.muxRunning && othersOn === 0) {
    showToast('At least one service must stay ON while ON AIR — use Stop instead.');
    return;
  }
  const cap = STATE.preset.capacity || { totalCu: 0, maxCu: 864 };
  const baseCu = STATE.muxRunning ? plannedTotalCu() : cap.totalCu;   // ON AIR: changes waiting for the restart included
  if (turnOn && baseCu + plannedCuOf(svc) > cap.maxCu) {
    showToast(`Not enough capacity: ${baseCu + plannedCuOf(svc)}/${cap.maxCu} CU${baseCu !== cap.totalCu ? ' (changes waiting included)' : ''}`);
    return;
  }
  const save = () => api(`/api/services/${svc.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: turnOn }) });
  toggleBusy = true;
  if (btn) btn.disabled = true;
  try {
    if (!STATE.muxRunning) {
      await save();
      return;
    }
    const choice = await askDeferChoice(`${turnOn ? 'Put' : 'Take'} ${name} ${turnOn ? 'on air' : 'off air'}?`);
    if (!choice) return;
    if (choice === 'later') {
      await api(`/api/services/${svc.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: turnOn, deferMux: true }) });
      showToast(`${name}: ${turnOn ? 'ON' : 'OFF'} at the next multiplex restart`, 'success');
      return;
    }
    await api('/api/mux/stop', { method: 'POST', body: '{}' });
    let saveErr = null;
    try { await save(); } catch (err) { saveErr = err; }
    try {
      await api('/api/mux/start', { method: 'POST', body: '{}' });
    } catch (err) {
      showToast(`Multiplex restart FAILED — press Start: ${err.message || err}`);
      return;
    }
    if (saveErr) showToast(`Change not saved, multiplex restarted with the previous settings: ${saveErr.message || saveErr}`);
  } catch (err) {
    showToast(err.message || String(err));
  } finally {
    toggleBusy = false;
    if (btn) btn.disabled = false;   // render() keeps the same button element when its HTML is unchanged
    await refresh();
  }
}

svcTableBody.addEventListener('click', async (e) => {
  const mark = e.target.closest('.dls-mark');
  if (mark) { showDlsBubble(mark); return; }   // phones: whole DLS text, the row is not selected
  const btn = e.target.closest('button');
  const row = e.target.closest('tr');

  // Handle button clicks (edit/delete)
  if (btn) {
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    const svc = STATE.preset.services.find((s) => s.id === id);

    if (act === 'spi') { $('#btnSpi')?.click(); return; }   // SPI data service row
    if (act === 'edit') {
      openDialogFor(svc);
    }
    if (act === 'toggle') {
      await toggleService(svc, btn);
    }
    if (act === 'del') {
      if (STATE.muxRunning && svc?.enabled !== false) return;
      if (!confirm('Delete this service?')) return;
      await api(`/api/services/${id}`, { method: 'DELETE' });
      await refresh();
    }
    return;
  }

  // Handle row selection (if not clicking a button); a click on the selected row deselects it
  if (row && row.dataset.serviceId) {
    selectedServiceId = selectedServiceId === row.dataset.serviceId ? null : row.dataset.serviceId;
    render();  // Re-render to highlight selected row
  }
});

const META_FIELD_IDS = ['f_meta_mode', 'f_cover_lookup', 'f_default_dls', 'f_sls_url', 'f_json_url', 'f_json_interval', 'f_json_artist', 'f_json_title', 'f_json_dls', 'f_json_sls', 'f_json_start', 'f_json_duration', 'f_json_trackmax', 'f_json_logoevery', 'f_logo_rotate', 'f_json_default_dls', 'f_dlplus_enabled'];
// Metadata part of the service payload (used by OK and by the Metadata 'Validate' button)
function metaPayload() {
  return {
    metadata: {
      mode: $('#f_meta_mode').value === 'OFF' ? 'NONE' : $('#f_meta_mode').value,   // 'None' button = NONE without DLS
      defaultDls: $('#f_default_dls').value.trim() || null,
      slsUrl: $('#f_sls_url').value.trim() || null,
      url: $('#f_json_url').value.trim() || null,
      intervalSec: Number($('#f_json_interval').value || 10),
      // empty = default key on the server (artist / title / slide), kept empty so the field reopens empty
      artistKey: $('#f_json_artist').value.trim(),
      titleKey: $('#f_json_title').value.trim(),
      slsKey: $('#f_json_sls').value.trim(),
      dlsKey: $('#f_json_dls').value.trim(),   // free DLS text of the feed (empty = "Artist - Title")
      startKey: $('#f_json_start').value.trim() || null,
      durationKey: $('#f_json_duration').value.trim() || null,
      trackMaxMin: Math.max(0, Math.min(60, Math.round(Number($('#f_json_trackmax').value)))) || 0,
      coverLookup: $('#f_cover_lookup').value === 'web' ? 'web' : '',   // Stream (ICY): cover from iTunes / Deezer
      logoEverySec: $('#f_json_logoevery').value === '' ? 40 : Math.max(0, Math.min(3600, Math.round(Number($('#f_json_logoevery').value)))) || 0,
      logoRotateSec: Math.max(0, Math.min(3600, Math.round(Number($('#f_logo_rotate').value)))) || 0,   // no cover: one logo at a time, N s each
      dlsIncluded: true,
      defaultDlsAllowed: $('#f_meta_mode').value !== 'OFF' && $('#f_json_default_dls').value === 'yes'
    },
    dlplus: {
      enabled: $('#f_dlplus_enabled').value !== 'no'
    }
  };
}

// Metadata 'Validate': saves only the metadata (no encoder restart, applied at the next
// metadata tick ≤ 1 s) and keeps the dialog open so the result shows in "On air now"
$('#btnMetaApply')?.addEventListener('click', async (e) => {
  if (!editingId) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api(`/api/services/${editingId}`, { method: 'PATCH', body: JSON.stringify(metaPayload()) });
    snapshotSvcForm(META_FIELD_IDS);   // these are saved now: no 'unsaved changes' prompt for them
    await refresh();
    btn.textContent = '✓ Applied';
  } catch (err) {
    btn.textContent = 'Error';
    alert(err.message || String(err));
  }
  setTimeout(() => { btn.textContent = 'Validate'; btn.disabled = false; }, 1500);
});

$('#svcForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showServiceError('');
  const requiredFields = [];
  if (!$('#f_ps8').value.trim()) requiredFields.push('PS8');
  if (!$('#f_pi').value.trim()) requiredFields.push('PI');
  if (!$('#f_lang').value.trim()) requiredFields.push('Language');
  if (requiredFields.length) {
    showServiceError(`Required fields: ${requiredFields.join(', ')}`);
    return;
  }

  const { errors, normalizedPi } = validateServiceForm();
  if (errors.length) {
    showServiceError(errors.join(' '));
    return;
  }

  const payload = {
    identity: {
      pi: normalizedPi || undefined,
      ps8: $('#f_ps8').value.trim(),
      ps16: $('#f_ps16').value.trim(),   // '' clears it (null kept the previous label; the mux then uses PS8)
      pty: Number($('#f_pty').value || 10),
      languageHex: $('#f_lang').value.trim() || undefined
    },
    dab: {
      bitrateKbps: Number($('#f_bitrate').value),
      protectionLevel: Number($('#f_prot').value || 3),
      eepMode: (editingId && STATE?.preset?.services?.find((x) => x.id === editingId)?.dab?.eepMode) || 'A',   // an EEP-B service stays EEP-B
      padSize: Number($('#f_padsize').value || 58)
    },
    pad: { sls: { enabled: $('#f_slideshow').value !== '0' } },
    linking: readLinking(),   // null = none (absent from the .mux)
    input: {
      mode: $('#f_src').value,
      uri: $('#f_uri').value.trim() || null,
      backupUri: $('#f_backup').value.trim(),   // '' clears it (null kept the previous backup stream)
      backupMode: $('#f_backup_mode')?.value || '',
      encoderBufferMs: Number($('#f_encbuf').value || 200),
      dropoutBufferSec: Math.max(0, Math.min(120, Math.round(Number($('#f_dropbuf')?.value || 0)))),
      driftComp: $('#f_drift')?.value === '1',
      zmqBuffer: Number($('#f_zbuf').value || 40),
      zmqPrebuffering: Number($('#f_zpre').value || 20),
      ediTransport: $('#f_edi_transport')?.value === 'tcp' ? 'tcp' : 'udp'
    },
    audio: {
      gainDb: Number($('#f_gain').value || 0),
      sampleRateHz: Number($('#f_sr').value || 48000),
      channels: Number($('#f_ch').value || 2),
      codec: $('#f_codec').value
    },
    watchdog: {
      enabled: true,
      silenceThresholdSec: Number($('#f_thresh').value || 10),
      switchToBackupOnSilence: $('#f_switch').value === '1',
      returnToMainAfterSec: Number($('#f_return').value || 60)
    },
    ...metaPayload()
  };

  // AES67: address:port + format row → aes67://address:port?format=&rate=&channels=[&iface=]
  if ($('#f_src').value === 'AES67') {
    const hp = String(payload.input.uri || '').replace(/^aes67:\/\//i, '').replace(/[/?].*$/, '');
    if (!/^(22[4-9]|23\d)(\.\d{1,3}){3}(:\d{1,5})?$/.test(hp)) {
      showServiceError('AES67: enter the multicast address of the stream, e.g. 239.69.1.2:5004 (as in its SDP).');
      return;
    }
    const iface = $('#f_aes67_iface').value.trim();
    payload.input.uri = `aes67://${hp.includes(':') ? hp : `${hp}:5004`}?format=${$('#f_aes67_format').value}&rate=${$('#f_aes67_rate').value}&channels=${$('#f_aes67_ch').value}${iface ? `&iface=${encodeURIComponent(iface)}` : ''}`;
    if (payload.input.backupUri && !/^https?:\/\//i.test(payload.input.backupUri)) {
      showServiceError('With an AES67 source, the backup must be a web stream (http:// or https://).');
      return;
    }
  }
  // EDI: freezes odr-dabmux; ZMQ: frames dropped, longer silence at start, nothing gained
  if (payload.input.zmqPrebuffering > payload.input.zmqBuffer) {
    showServiceError('The prebuffer cannot be bigger than the buffer. Suggested: 40 / 20 for a direct input, 80 / 40 for a web stream.');
    return;
  }
  // Sound card: one ALSA device can be opened by one encoder only; its backup is a web stream
  if ($('#f_src').value === 'ALSA') {
    if (payload.input.backupUri && !/^https?:\/\//i.test(payload.input.backupUri)) {
      showServiceError('With a sound card, the backup must be a web stream (http:// or https://).');
      return;
    }
    const dev = String(payload.input.uri || '').toLowerCase();
    const other = STATE.preset.services.find((s) => s.id !== editingId && String(s.input?.mode || '').toUpperCase() === 'ALSA'
      && String(s.input?.uri || '').toLowerCase() === dev);
    if (other) {
      showServiceError(`Sound card ${payload.input.uri} is already used by ${other.identity?.ps8 || other.id}.`);
      return;
    }
  }

  // ZMQ/EDI direct: input port chosen by the user (empty on a new service = automatic)
  if (['ZMQ', 'EDI'].includes($('#f_src').value)) {
    const rawPort = String($('#f_direct_port').value || '').trim();
    if (rawPort) {
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        showServiceError('Input port must be a number between 1024 and 65535.');
        return;
      }
      const other = STATE.preset.services.find((s) => s.id !== editingId && s.network?.ediOutputTcp?.port === port);
      if (other) {
        showServiceError(`Port ${port} is already used by ${other.identity?.ps8 || other.id}.`);
        return;
      }
      payload.network = { ediOutputTcp: { port } };
    }
  }

  // Sound card: a card the server does not have is said before saving (the encoder would restart in a loop)
  if ($('#f_src').value === 'ALSA' && payload.input.uri) {
    try {
      const r = await checkAlsaDevice(payload.input.uri);
      if (r.ok === false && !confirm(`${r.message}.\n\nThe encoder of this service will not start with it. Save anyway?`)) return;
    } catch { /* check not possible: save as before */ }
  }

  const needMuxRestart = Boolean(editingId && restartFieldsChanged());
  if (needMuxRestart) {
    // Refuse before stopping anything if the new bitrate/protection would not fit (Start would fail)
    const cur = STATE.preset.services.find((s) => s.id === editingId);
    const cap = STATE.preset.capacity || { totalCu: 0, maxCu: 864 };
    // after the restart: changes waiting for it included (a Restart now applies them too)
    const newTotal = plannedTotalCu() + (cur && plannedOn(cur) ? estimateCu(payload.dab.bitrateKbps, payload.dab.protectionLevel, payload.dab.eepMode) - plannedCuOf(cur) : 0);
    if (newTotal > cap.maxCu) {
      showServiceError(`Capacity exceeded: ${newTotal}/${cap.maxCu} CU — the multiplex could not restart.`);
      return;
    }
    // PI: renames the service (MOT dir, process keys) → never waits, restart now as before
    const piChanged = $('#f_pi').value !== restartSnapshot[MUX_RESTART_FIELDS.indexOf('f_pi')];
    const choice = piChanged
      ? (confirm('These changes require restarting the multiplex.\nALL services go off air for a few seconds.\n\nApply and restart now?') ? 'now' : '')
      : await askDeferChoice();
    if (!choice) return;
    if (choice === 'later') payload.deferMux = true;
  }
  const restartNow = needMuxRestart && !payload.deferMux;
  const wasEdit = Boolean(editingId);

  try {
    if (restartNow) {
      await api('/api/mux/stop', { method: 'POST', body: '{}' });
      let saveErr = null;
      try {
        await api(`/api/services/${editingId}`, { method: 'PATCH', body: JSON.stringify(payload) });
      } catch (err) { saveErr = err; }
      if (!saveErr) dlg.close();
      try {
        await api('/api/mux/start', { method: 'POST', body: '{}' });
      } catch (err) {
        await refresh();
        throw new Error(`Multiplex restart FAILED — press Start: ${err.message || err}${saveErr ? ` (changes not saved: ${saveErr.message})` : ''}`);
      }
      if (saveErr) {
        await refresh();
        throw new Error(`Changes not saved, multiplex restarted with the previous settings: ${saveErr.message || saveErr}`);
      }
    } else if (editingId) {
      const saved = await api(`/api/services/${editingId}`, { method: 'PATCH', body: JSON.stringify(payload) });
      const who = payload.identity?.ps8 || 'Service';
      const onAir = [(saved?.liveApplied || []).includes('identity.ps8') && 'name', (saved?.liveApplied || []).includes('identity.pty') && 'PTY'].filter(Boolean).join(' and ');
      if (saved?.liveError) showToast(`${who}: ${onAir ? `${onAir} changed on air; ` : ''}not changed on air: ${saved.liveError} — applied at the next multiplex restart`, 'warn');
      else if (payload.deferMux) showToast(`${who}: saved — ${onAir ? `${onAir} changed on air, the rest ` : ''}applied at the next multiplex restart`, 'success');
      else if (onAir) showToast(`${who}: ${onAir} changed on air — no restart`, 'success');
    } else {
      const created = await api('/api/services', { method: 'POST', body: JSON.stringify(payload) });
      if (created?.enabled === false) {   // added while ON AIR
        showToast(`${payload.identity?.ps8 || 'Service'} added OFF — press ON to put it on air`, 'success');
      }
    }
    dlg.close();
    await refresh();
    // new service without a picture address: logo made from its name; renamed: a generated logo follows the name
    const pi = String(payload.identity?.pi || '').replace(/^0x/i, '').toUpperCase();
    const savedSvc = STATE?.preset?.services?.find((s) => String(s.identity?.pi || '').replace(/^0x/i, '').toUpperCase() === pi);
    if (savedSvc && (wasEdit || !savedSvc.metadata?.slsUrl)) {
      const name = payload.identity?.ps8 || savedSvc.identity?.ps8;   // may still wait for a restart in the preset
      await autoLogoAfterSave({ ...savedSvc, identity: { ...savedSvc.identity, ps8: name } }, wasEdit ? 'renamed' : 'missing');
    }
  } catch (err) {
    alert(err.message || String(err));
  }
});

$('#btnExportConfig')?.addEventListener('click', async () => {
  try {
    const payload = await api('/api/export/full');
    const defaultName = configExportBaseName(payload);
    const fileName = prompt('Configuration file name:', defaultName);
    if (!fileName) return; // User cancelled
    const sanitized = fileName.trim().replace(/\.json$/i, ''); // Remove .json if present
    downloadJson(`${sanitized}.json`, payload);
  } catch (err) {
    alert(err.message || String(err));
  }
});

$('#btnImportAll')?.addEventListener('click', () => {
  fileImportAll?.click();
});

$('#btnExportService')?.addEventListener('click', async () => {
  try {
    if (!selectedServiceId) {
      alert('Please select a service from the list by clicking on a row.');
      return;
    }
    await exportService(selectedServiceId);
  } catch (err) {
    alert(err.message || String(err));
  }
});

$('#btnImportService')?.addEventListener('click', () => {
  fileImportService?.click();
});

$('#btnExportAllServices')?.addEventListener('click', async () => {
  try {
    // Download ZIP file directly from endpoint
    const link = document.createElement('a');
    link.href = '/api/export/all-services';
    link.download = `all-services-${configExportBaseName({ settings: STATE?.settings, preset: STATE?.preset })}.zip`;   // e.g. all-services-DABcast_WebUI.zip
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (err) {
    alert(err.message || String(err));
  }
});

fileImportAll?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    await importAllConfig(file);
  } catch (err) {
    alert(err.message || String(err));
  } finally {
    e.target.value = '';
  }
});

fileImportService?.addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;

  let imported = 0;
  let failed = 0;
  const errors = [];
  const portNotes = [];

  for (const file of files) {
    try {
      const note = await importService(file);
      if (note) portNotes.push(note);
      imported++;
    } catch (err) {
      failed++;
      errors.push(`${file.name}: ${err.message || String(err)}`);
    }
  }

  e.target.value = '';

  // Show summary
  const offNote = (STATE?.muxRunning && imported ? '\n\nON AIR: imported services are OFF — press ON to put them on air.' : '')
    + (portNotes.length ? `\n\nInput port already used, a free one was assigned:\n${portNotes.join('\n')}` : '');
  if (failed === 0) {
    alert(`✓ ${imported} service(s) imported successfully!${offNote}`);
  } else if (imported === 0) {
    alert(`✗ Import failed:\n\n${errors.join('\n')}`);
  } else {
    alert(`Import completed:\n✓ ${imported} service(s) imported\n✗ ${failed} failed\n\n${errors.join('\n')}${offNote}`);
  }
});

// periodic refresh for live status
refresh();
refreshAlertsDot();
let refreshTimer = setInterval(refresh, 2500);

// Update check: once at startup (after first state load), then every hour
setTimeout(checkForUpdate, 5000);
setInterval(checkForUpdate, 3600000);

// mux form
$('#muxForm').addEventListener('input', updateMuxRestartWarn);
$('#muxForm').addEventListener('change', updateMuxRestartWarn);
$('#muxForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const ok = await saveMuxSettings();
    if (ok !== false) dlgMux.close();
  } catch (err) {
    alert(err.message || String(err));
  }
});

// ═══════════════════════════════════════════════
// ═══════════════════════════════════════════════


// Drop-down lists of the dialogs (mouse only): browsers keep the native list inside the page, so a
// long list (bitrate, PTY, language) with no room above nor below is drawn over the field itself
// and the button release picks whatever option is under the cursor. Our own list is always placed
// beside the field (scrolls when needed); the <select> stays the source of truth (value, keyboard,
// change events). Touch keeps the native picker.
let _selPop = null;
let _lastPointer = 'mouse';
document.addEventListener('pointerdown', (e) => { _lastPointer = e.pointerType; }, true);
function closeSelPop() { _selPop?.el.remove(); _selPop = null; }
document.addEventListener('mousedown', (e) => {
  if (_selPop && !_selPop.el.contains(e.target)) { const same = e.target === _selPop.sel; closeSelPop(); if (same) { e.preventDefault(); return; } }
  const sel = e.target;
  if (e.button !== 0 || _lastPointer !== 'mouse' || sel.tagName !== 'SELECT' || sel.multiple || sel.disabled) return;
  const host = sel.closest('dialog');
  if (!host) return;
  e.preventDefault();
  sel.focus();
  const el = document.createElement('div');
  el.className = 'sel-pop';
  for (const node of sel.children) {
    const opts = node.tagName === 'OPTGROUP' ? [...node.children] : [node];
    if (node.tagName === 'OPTGROUP') { const g = document.createElement('div'); g.className = 'sel-pop-group'; g.textContent = node.label; el.appendChild(g); }
    for (const o of opts) {
      if (o.hidden || o.style.display === 'none') continue;
      const it = document.createElement('div');
      it.className = 'sel-pop-item' + (o.selected ? ' selected' : '') + (o.disabled ? ' disabled' : '');
      it.textContent = o.dataset.full || o.textContent;   // e.g. ECC: short code in the field, countries in the list
      if (!o.disabled) it.addEventListener('click', () => {
        closeSelPop();
        if (sel.value !== o.value) { sel.value = o.value; sel.dispatchEvent(new Event('input', { bubbles: true })); sel.dispatchEvent(new Event('change', { bubbles: true })); }
      });
      el.appendChild(it);
    }
  }
  host.appendChild(el);
  const r = sel.getBoundingClientRect();
  const below = innerHeight - r.bottom - 8, above = r.top - 8;
  const down = below >= Math.min(el.scrollHeight, 240) || below >= above;
  el.style.left = `${Math.max(4, Math.min(r.left, innerWidth - Math.max(r.width, el.offsetWidth) - 4))}px`;
  el.style.minWidth = `${r.width}px`;
  el.style.maxHeight = `${Math.max(120, down ? below : above)}px`;
  el.style.top = down ? `${r.bottom + 2}px` : `${Math.max(4, r.top - 2 - el.offsetHeight)}px`;
  el.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  _selPop = { el, sel };
}, true);
document.addEventListener('keydown', (e) => { if (_selPop) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); } closeSelPop(); } }, true);
document.addEventListener('scroll', (e) => { if (_selPop && !_selPop.el.contains(e.target)) closeSelPop(); }, true);
addEventListener('resize', closeSelPop);
document.addEventListener('close', closeSelPop, true);

// ── Advanced diagnostics (Sys. info): history kept by the server (diagCollector.js), read-only ──
// Charts share one time axis; drag = zoom, double-click = zoom out, hover = values on every chart.
// Full load at opening / radio / range change and every 60 s, new samples only every 5 s (1 h view).
const DIAG_CHARTS = [
  { id: 'buf', title: 'Mux input buffer', unit: 'ms', src: 'radio', big: true, band: ['minFillMs', 'maxFillMs'],
    series: [{ k: 'maxFillMs', label: 'max fill', color: '#5dade2' }, { k: 'minFillMs', label: 'min fill', color: '#2ecc71' }] },
  { id: 'cpu', title: 'CPU', unit: '% of all cores', max: 100, series: [
    { k: 'cpu', label: 'total', color: '#5dade2' }, { k: 'cpuCoreMax', label: 'busiest core', color: '#f39c12' },
    { k: 'odrCpu', label: 'ODR tools', color: '#2ecc71' }, { k: 'encCpu', label: 'this encoder', color: '#e84393', src: 'radio' }] },
  { id: 'psi', title: 'Waiting (pressure)', unit: '%', series: [
    { k: 'psiCpu', label: 'CPU', color: '#5dade2' }, { k: 'psiIo', label: 'disk', color: '#f39c12' }, { k: 'psiMem', label: 'memory', color: '#e84393' }] },
  { id: 'disk', title: 'Disk', unit: '%', max: 100, series: [
    { k: 'diskBusyPct', label: 'busy', color: '#f39c12' }, { k: 'iowait', label: 'I/O wait', color: '#e74c3c' }] },
  { id: 'diskio', title: 'Disk traffic', unit: 'kB/s', series: [
    { k: 'diskReadKBs', label: 'read', color: '#5dade2' }, { k: 'diskWriteKBs', label: 'write', color: '#f39c12' }] },
  { id: 'net', title: 'Network', unit: 'kbit/s', series: [
    { k: 'netRxKbps', label: 'in', color: '#5dade2' }, { k: 'netTxKbps', label: 'out', color: '#2ecc71' }, { k: 'netErr', label: 'errors / drops', color: '#e74c3c' }] },
  { id: 'mem', title: 'Memory and temperature', unit: '', max: 100, series: [
    { k: 'memPct', label: 'memory %', color: '#5dade2' }, { k: 'tempC', label: 'temperature °C', color: '#e67e22' }] },
];
const DIAG_EV_COLOR = { underrun: '#e74c3c', crash: '#e74c3c', overrun: '#e67e22', stream: '#e67e22', mux: '#3498db', throttle: '#9b59b6', timer: '#5d6d8a' };
const _dg = { range: '1h', svc: localStorage.getItem('dabcast.diagSvc') || '', data: null, timers: [], zoom: null, hover: null, drag: null, timer: null, full: 0, busy: false };

function diagDomain() {
  if (_dg.zoom) return _dg.zoom;
  const now = _dg.data?.now || Date.now();
  return [now - (_dg.range === '24h' ? 24 * 3600000 : 3600000), now];
}
function diagFmtTime(t, withSec) {
  const d = new Date(t);
  return d.toLocaleTimeString([], withSec ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
}
function diagSeries(src, k) {
  const s = src === 'radio' ? _dg.data?.radio : _dg.data?.sys;
  return s && s[k] ? { t: s.t, v: s[k] } : null;
}
function diagEvents() {
  const evs = (_dg.data?.events || []).filter((e) => !e.svc || e.svc === _dg.svc);
  if ($('#diagTimers')?.checked) for (const x of _dg.timers) evs.push({ t: x.t, kind: 'timer', text: `Linux timer: ${x.unit}` });
  return evs.sort((a, b) => a.t - b.t);
}

function diagBuild() {
  const host = $('#diagCharts');
  host.innerHTML = DIAG_CHARTS.map((c) => `<div class="diag-chart${c.big ? ' big' : ''}" data-c="${c.id}">
    <div class="diag-chart-title"><b>${esc(c.title)}${c.unit ? ` (${esc(c.unit)})` : ''}</b>${c.series.map((s) => `<span class="diag-key"><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}${c.id === 'buf' ? '<span class="diag-key"><i style="background:#e74c3c"></i>underrun</span><span class="diag-key"><i style="background:#e67e22"></i>overrun / stream</span>' : ''}</div>
    <canvas></canvas><canvas style="position:absolute;left:0;bottom:0;background:none;border-color:transparent"></canvas><div class="diag-tip" hidden></div></div>`).join('');
  host.querySelectorAll('.diag-chart').forEach((el) => {
    const ov = el.querySelectorAll('canvas')[1];
    const tAt = (ev) => { const r = ov.getBoundingClientRect(); const [a, b] = diagDomain(); return a + (b - a) * Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)); };
    ov.addEventListener('mousemove', (ev) => {
      _dg.hover = { t: tAt(ev), chart: el.dataset.c, x: ev.offsetX };
      if (_dg.drag) _dg.drag.t1 = _dg.hover.t;
      diagOverlay();
    });
    ov.addEventListener('mouseleave', () => { _dg.hover = null; diagOverlay(); });
    ov.addEventListener('mousedown', (ev) => { ev.preventDefault(); _dg.drag = { t0: tAt(ev), t1: tAt(ev) }; });
    ov.addEventListener('dblclick', () => { _dg.zoom = null; diagDraw(); });
  });
}
addEventListener('mouseup', () => {
  const d = _dg.drag; _dg.drag = null;
  if (!d) return;
  const [a, b] = [Math.min(d.t0, d.t1), Math.max(d.t0, d.t1)];
  const [x0, x1] = diagDomain();
  if (b - a > (x1 - x0) / 150 && b - a >= 10000) { _dg.zoom = [a, b]; diagDraw(); } else diagOverlay();
});

function diagCanvas(cv) {
  const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}
const DIAG_PAD = { l: 44, r: 8, t: 6, b: 16 };

function diagDraw() {
  if (!_dg.data) return;
  $('#diagReset').disabled = !_dg.zoom;
  const [x0, x1] = diagDomain();
  const span = x1 - x0, evs = diagEvents();
  const step = [10e3, 30e3, 60e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3].find((s) => span / s <= 8) || 21600e3;
  for (const c of DIAG_CHARTS) {
    const el = $(`#diagCharts .diag-chart[data-c="${c.id}"]`);
    const cv = el.querySelector('canvas');
    const { ctx, w, h } = diagCanvas(cv);
    const X = (t) => DIAG_PAD.l + (t - x0) / span * (w - DIAG_PAD.l - DIAG_PAD.r);
    const lines = c.series.map((s) => ({ ...s, d: diagSeries(s.src || c.src || 'sys', s.k) })).filter((s) => s.d);
    let ymax = c.max || 0;
    if (!c.max) for (const s of lines) for (let i = 0; i < s.d.t.length; i++) if (s.d.t[i] >= x0 && s.d.t[i] <= x1 && s.d.v[i] > ymax) ymax = s.d.v[i];
    if (!c.max) { ymax = Math.max(1, ymax * 1.05); const p = 10 ** Math.floor(Math.log10(ymax)); ymax = [1, 2, 2.5, 5, 10].find((m) => m * p >= ymax) * p; }
    const Y = (v) => h - DIAG_PAD.b - Math.min(1, v / ymax) * (h - DIAG_PAD.t - DIAG_PAD.b);
    ctx.font = '10px sans-serif'; ctx.fillStyle = '#8892b0'; ctx.strokeStyle = '#2a3045'; ctx.lineWidth = 1;
    for (const f of [0, 0.5, 1]) {
      const y = Math.round(Y(ymax * f)) + 0.5;
      ctx.beginPath(); ctx.moveTo(DIAG_PAD.l, y); ctx.lineTo(w - DIAG_PAD.r, y); ctx.stroke();
      ctx.textAlign = 'right'; ctx.fillText(String(Math.round(ymax * f * 10) / 10), DIAG_PAD.l - 4, y + 3);
    }
    ctx.textAlign = 'center';
    for (let t = Math.ceil(x0 / step) * step; t <= x1; t += step) ctx.fillText(diagFmtTime(t, step < 60e3), X(t), h - 3);
    ctx.save(); ctx.beginPath(); ctx.rect(DIAG_PAD.l, 0, w - DIAG_PAD.l - DIAG_PAD.r, h - DIAG_PAD.b); ctx.clip();
    if (c.id === 'buf') {
      const st = diagSeries('radio', 'state');
      if (st) for (let i = 0; i < st.t.length; i++) if (st.v[i] >= 2) {   // silence / no data
        ctx.fillStyle = st.v[i] >= 3 ? 'rgba(231,76,60,.18)' : 'rgba(136,146,176,.15)';
        ctx.fillRect(X(st.t[i]) - 1, 0, Math.max(2, X(st.t[i] + (_dg.range === '24h' ? 30e3 : 2e3)) - X(st.t[i])), h);
      }
      const lo = diagSeries('radio', c.band[0]), hi = diagSeries('radio', c.band[1]);
      if (lo && hi) {
        ctx.fillStyle = 'rgba(93,173,226,.15)';
        for (let i = 1; i < lo.t.length; i++) {
          if ([lo.v[i], lo.v[i - 1], hi.v[i], hi.v[i - 1]].some((v) => v == null) || lo.t[i] < x0 - 60e3 || lo.t[i - 1] > x1 + 60e3) continue;
          ctx.beginPath(); ctx.moveTo(X(lo.t[i - 1]), Y(hi.v[i - 1])); ctx.lineTo(X(lo.t[i]), Y(hi.v[i])); ctx.lineTo(X(lo.t[i]), Y(lo.v[i])); ctx.lineTo(X(lo.t[i - 1]), Y(lo.v[i - 1])); ctx.fill();
        }
      }
    }
    for (const e of evs) {
      if (e.t < x0 || e.t > x1) continue;
      if (c.id !== 'buf' && !['underrun', 'crash', 'timer', 'mux'].includes(e.kind)) continue;
      const col = DIAG_EV_COLOR[e.kind]; if (!col) continue;
      ctx.strokeStyle = col; ctx.globalAlpha = c.id === 'buf' || e.kind === 'underrun' ? 0.9 : 0.5; ctx.setLineDash(e.kind === 'timer' ? [3, 3] : []);
      const x = Math.round(X(e.t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h - DIAG_PAD.b); ctx.stroke();
    }
    ctx.globalAlpha = 1; ctx.setLineDash([]); ctx.lineWidth = 1.3;
    for (const s of lines) {
      ctx.strokeStyle = s.color; ctx.beginPath();
      let pen = false, lastT = 0;
      const gap = _dg.range === '24h' ? 90e3 : 15e3;
      for (let i = 0; i < s.d.t.length; i++) {
        const t = s.d.t[i], v = s.d.v[i];
        if (v == null || t < x0 - 60e3 || t > x1 + 60e3) { pen = false; continue; }
        if (pen && t - lastT <= gap) ctx.lineTo(X(t), Y(v)); else ctx.moveTo(X(t), Y(v));
        pen = true; lastT = t;
      }
      ctx.stroke();
    }
    ctx.restore();
  }
  diagOverlay();
}

function diagNearest(d, t) {
  if (!d || !d.t.length) return null;
  let lo = 0, hi = d.t.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (d.t[m] < t) lo = m + 1; else hi = m; }
  if (lo > 0 && Math.abs(d.t[lo - 1] - t) < Math.abs(d.t[lo] - t)) lo--;
  return Math.abs(d.t[lo] - t) <= (_dg.range === '24h' ? 60e3 : 5e3) ? d.v[lo] : null;
}
function diagOverlay() {
  if (!_dg.data) return;
  const [x0, x1] = diagDomain();
  for (const c of DIAG_CHARTS) {
    const el = $(`#diagCharts .diag-chart[data-c="${c.id}"]`);
    const ov = el.querySelectorAll('canvas')[1], base = el.querySelector('canvas');
    ov.style.width = `${base.clientWidth}px`; ov.style.height = `${base.clientHeight}px`;
    const { ctx, w, h } = diagCanvas(ov);
    const X = (t) => DIAG_PAD.l + (t - x0) / (x1 - x0) * (w - DIAG_PAD.l - DIAG_PAD.r);
    const tip = el.querySelector('.diag-tip');
    tip.hidden = true;
    if (_dg.drag) {
      ctx.fillStyle = 'rgba(52,152,219,.2)';
      ctx.fillRect(X(Math.min(_dg.drag.t0, _dg.drag.t1)), 0, Math.abs(X(_dg.drag.t1) - X(_dg.drag.t0)), h - DIAG_PAD.b);
    }
    if (!_dg.hover) continue;
    const x = Math.round(X(_dg.hover.t)) + 0.5;
    ctx.strokeStyle = 'rgba(216,223,240,.5)'; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h - DIAG_PAD.b); ctx.stroke();
    if (_dg.hover.chart !== c.id) continue;
    const vals = c.series.map((s) => { const v = diagNearest(diagSeries(s.src || c.src || 'sys', s.k), _dg.hover.t); return v == null ? null : `${esc(s.label)} ${Math.round(v * 10) / 10}`; }).filter(Boolean);
    const near = diagEvents().filter((e) => Math.abs(X(e.t) - X(_dg.hover.t)) <= 3).slice(0, 3).map((e) => esc(diagEvText(e)));
    tip.innerHTML = [`<b>${diagFmtTime(_dg.hover.t, true)}</b>`, ...vals, ...near].join('<br>');
    tip.hidden = false;
    tip.style.left = `${Math.min(_dg.hover.x + 12, w - tip.offsetWidth - 4)}px`; tip.style.top = '16px';
  }
}

function diagEvText(e) {
  const name = (id) => _dg.data?.radios?.find((r) => r.id === id)?.name || id;
  if (e.kind === 'underrun') return `Underrun ×${e.n} (${name(e.svc)})`;
  if (e.kind === 'overrun') return `Overrun ×${e.n} (${name(e.svc)})`;
  return e.svc && !String(e.text).includes(e.svc) ? `${name(e.svc)}: ${e.text}` : String(e.text);
}
function diagSide() {
  const hints = _dg.data?.hints;
  $('#diagHints').innerHTML = !_dg.data?.radio ? '<div class="diag-hint">Choose a radio (the multiplex must be ON AIR to collect its buffer).</div>'
    : (hints || []).map((x) => `<div class="diag-hint ${x.level}">${esc(x.text)}</div>`).join('') || '<div class="diag-hint">Not enough data yet.</div>';
  const evs = diagEvents().reverse().slice(0, 300);
  $('#diagEvents').innerHTML = evs.length ? evs.map((e) => `<div class="diag-ev ${e.kind}" data-t="${e.t}" title="Click: zoom on ± 2 min"><time>${diagFmtTime(e.t, true)}</time><span>${esc(diagEvText(e))}</span></div>`).join('') : '<div class="muted">No event in this period.</div>';
}
$('#diagEvents')?.addEventListener('click', (ev) => {
  const t = Number(ev.target.closest('.diag-ev')?.dataset.t);
  if (t) { _dg.zoom = [t - 120e3, t + 120e3]; diagDraw(); }
});

function diagMerge(inc) {
  const D = _dg.data;
  const add = (dst, src) => {
    if (!dst || !src) return;
    const last = dst.t[dst.t.length - 1] ?? 0, keepFrom = inc.now - 3600000;
    for (let i = 0; i < src.t.length; i++) if (src.t[i] > last) for (const k in src) dst[k].push(src[k][i]);
    const cut = dst.t.findIndex((t) => t >= keepFrom);
    if (cut > 0) for (const k in dst) if (Array.isArray(dst[k])) dst[k].splice(0, cut);
  };
  add(D.sys, inc.sys);
  if (D.radio && inc.radio) { const { id, name, ...r } = inc.radio; add(D.radio, r); }
  const seen = new Set(D.events.map((e) => `${e.t}|${e.kind}|${e.svc}|${e.text}`));
  for (const e of inc.events) if (!seen.has(`${e.t}|${e.kind}|${e.svc}|${e.text}`)) D.events.push(e);
  D.now = inc.now; D.radios = inc.radios;
}
async function diagLoad(full) {
  if (_dg.busy) return;
  _dg.busy = true;
  try {
    const q = `range=${_dg.range}&svc=${encodeURIComponent(_dg.svc)}`;
    if (full || !_dg.data || _dg.range === '24h') {
      const d = await api(`/api/diag?${q}`);
      if (d.radios.length && !d.radios.some((r) => r.id === _dg.svc)) { _dg.svc = d.radios[0].id; _dg.busy = false; return diagLoad(true); }
      _dg.data = d; _dg.full = Date.now();
      const sel = $('#diagSvc');
      sel.innerHTML = d.radios.length ? d.radios.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('') : '<option value="">(no radio yet)</option>';
      sel.value = _dg.svc;
      diagSide();
    } else {
      const since = _dg.data.sys.t[_dg.data.sys.t.length - 1] || 0;
      diagMerge(await api(`/api/diag?${q}&since=${since}`));
      diagSide();
    }
    $('#diagStatus').textContent = `Updated ${diagFmtTime(Date.now(), true)}`;
    diagDraw();
  } catch (e) {
    $('#diagStatus').textContent = `Error: ${e.message || e}`;
  } finally { _dg.busy = false; }
}

$('#btnAdvDiag')?.addEventListener('click', async () => {
  const dlg = $('#dlgDiag');
  if (!$('#diagCharts').children.length) diagBuild();
  _dg.zoom = null; _dg.data = null;
  dlg.showModal();
  api('/api/diag/timers').then((t) => { _dg.timers = Array.isArray(t?.timers) ? t.timers : []; diagDraw(); diagSide(); }).catch(() => {});
  await diagLoad(true);
  clearInterval(_dg.timer);
  _dg.timer = setInterval(() => {
    if (document.hidden) return;
    const full = Date.now() - _dg.full >= 60e3;   // hints and 24 h view: every minute
    if (full || _dg.range === '1h') diagLoad(full);
  }, 5000);
});
$('#dlgDiag')?.addEventListener('close', () => { clearInterval(_dg.timer); _dg.timer = null; _dg.data = null; });
$('#diagSvc')?.addEventListener('change', (e) => { _dg.svc = e.target.value; localStorage.setItem('dabcast.diagSvc', _dg.svc); diagLoad(true); });
$('#diagRange')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-r]'); if (!b) return;
  _dg.range = b.dataset.r; _dg.zoom = null;
  $('#diagRange').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
  diagLoad(true);
});
$('#diagReset')?.addEventListener('click', () => { _dg.zoom = null; diagDraw(); });
$('#diagTimers')?.addEventListener('change', () => { diagDraw(); diagSide(); });
addEventListener('resize', () => { if (_dg.timer) diagDraw(); });
