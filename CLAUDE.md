# CLAUDE.md — DABcast AI Development Charter

> **Primary directive**: DABcast is a live DAB+ broadcast system running ON AIR on real hardware.
> Every code change carries a risk of interrupting live radio transmission.
> **Stability > elegance. Minimal patch > refactor. Compatibility > innovation.**

---

## 1. PROJECT OVERVIEW

DABcast is a Node.js/Express web application that manages a chain of ODR-mmbTools
processes to produce and multiplex DAB+ radio signals.

**Stack:**
- Backend: Node.js 24 (ESM `type: "module"`), Express 4, no TypeScript — the .deb embeds Node 24 LTS (pkg)
- Frontend: Vanilla JS single-page app (`web/app.js`), no framework, no build step
- Tests: Node.js built-in test runner (`node --test server/tests/*.test.js` — Node 24 no longer accepts a bare directory)  — **712 tests**; CI runs them on every PR (`.github/workflows/tests.yml`)
- Build: `esbuild` (bundle) → `@yao-pkg/pkg` (binary) → `dpkg-deb` (.deb package)
- Targets: `./build.sh` → amd64 | `./build.sh arm64` → Raspberry Pi OS 64-bit
- Service port: **9090** (default)

**ODR process chain (ON AIR) — encoder modes (GSTREAMER / VLC):**
```
odr-audioenc × N  ──ZMQ──► odr-dabmux ──EDI──► [odr-dabmod ──► hackrf_transfer]
odr-padenc × N   ──FIFO──► odr-audioenc
```
**Direct input modes (ZMQ / EDI per service):** no odr-audioenc, no odr-padenc — external encoder pushes audio directly to odr-dabmux subchannel.

**Transmission modes:** `EASYDAB` (default, net output) | `EDI` | `HACKRF` | `USRP1`

---

## 2. ARCHITECTURE SNAPSHOT

```
project root/
├── server/
│   ├── src/
│   │   ├── index.js              # Express app, API routes, auth middleware, autoStart
│   │   ├── appState.js           # Core state machine (1700+ lines) — mux lifecycle,
│   │   │                         # watchdog, failover, metadata loop, service CRUD
│   │   ├── defaults.js           # DEFAULT_SETTINGS, ALLOWED_BITRATES, PTY_LIST, DAB_FREQ_TABLE
│   │   ├── cu.js                 # Capacity Unit calculation (ETSI EN 300 401 EEP-A/B)
│   │   ├── logger.js             # FileLogger: append-only, rotation, dedup, optional notifier
│   │   ├── telegramNotifier.js   # Async Telegram Bot API log forwarding and rate limiting
│   │   ├── fsutil.js             # ensureDir, readJson, writeJson (atomic), safeExists
│   │   ├── slideImage.js         # SLS slide conversion: 320x240 JPEG, bands in the picture's edge colours
│   │   ├── player.js             # Web player: mux ETI monitor → dablin -p → ffmpeg MP3 (read-only)
│   │   ├── padMonitor.js         # DLS / DL+ of ZMQ/EDI direct inputs decoded from the mux ETI monitor (read-only)
│   │   ├── streamBuffer.js       # Anti-dropout buffer: ffmpeg → PCM in RAM → FIFO read by odr-audioenc (worker thread)
│   │   ├── systemCheck.js        # Sys. info: OS + components (installed / apt candidate / upstream), read-only
│   │   ├── preset.js             # Preset load/save helpers
│   │   ├── auth/
│   │   │   └── sessionAuth.js    # Signed session cookies, private secret, login rate limiter
│   │   ├── odr/
│   │   │   ├── processManager.js # spawn/stop/kill ODR processes, pids.json, orphan cleanup
│   │   │   ├── commandBuilder.js # Build odr-audioenc / odr-padenc / odr-dabmod command args
│   │   │   ├── muxBuilder.js     # Generate odr-dabmux .mux config file text
│   │   │   ├── dabmuxStats.js    # Read-only ZMQ (ZMTP 3) client for the dabmux management port
│   │   │   └── validate.js       # validateService() — normalization + errors + warnings
│   │   └── utils/
│   │       └── dlplus.js         # DL+ tag parsing, buildDlPlusFileContent, parseNowPlaying
│   └── tests/                    # 295 tests — run with: node --test server/tests/*.test.js
│
├── web/
│   ├── index.html                # Single-page app shell (all dialogs inline)
│   ├── app.js                    # Full frontend: STATE object, render(), API polling, dialogs
│   ├── login.html/js/css         # Integrated authentication screen
│   └── style.css                 # All styles (CSS variables, dark theme)
│
├── data/                         # Runtime data root (DABCAST_DATA_DIR or ../data from binary)
│   ├── settings.json             # Persisted app settings (atomic write)
│   ├── .auth-secret              # Session signing secret (0600, ignored, never served)
│   ├── .telegram.json            # Telegram secret config (0600, ignored, never served/exported)
│   ├── presets/                  # *.json preset files; demo.json = active preset
│   ├── runtime/                  # Generated: current.mux, *.dls, *.mta, pids.json, state.json
│   ├── mot/XXXX/                 # Per-service MOT dirs (XXXX = PI code, e.g. F9A3/)
│   │   └── slide/                # Slide images (logo.jpeg, etc.)
│   └── logs/                     # dabweb.log (append-only, 10 MB × 5 rotations)
│
├── build/                        # .deb packaging
│   ├── build.sh                  # Full build pipeline
│   ├── dabcast.service           # systemd unit file
│   └── debian/                   # control, postinst, prerm, postrm, conffiles, dabcast.default
│
```

**ON AIR state lifecycle:**
1. `startMux()` → `_initRuntime()` (reset ALL service runtime state)
2. For each enabled service: `_startService()` → spawn padenc + audioenc (skipped for ZMQ/EDI direct modes)
3. Spawn odr-dabmux
4. \[HACKRF only\] 500ms delay → spawn odr-dabmod → spawn hackrf_transfer
5. `muxRunning = true` → `_startWatchdog()` + `_startMetadataLoop()`
6. Watchdog loop (every 5s): `isRunning()` check + `headOk()` check → failover if needed
7. `stopMux()` → stop watchdog → stop ODR chain → reset service statuses

**Frontend polling:**
- `GET /api/state` called every **2500ms**
- Response replaces entire `STATE` object → `getState()` **must include every field** the frontend needs
- CSS stream dot logic: green = `status==='RUNNING' && activeUri===svc.input.uri`

---

## 3. SAFE CHANGE STRATEGY

### 3.1 — Fundamental Principle

> Every modification must be **local and minimal**.
> Preserve existing behavior by default.
> The burden of proof is on the change, not on keeping the status quo.

Before touching any file, answer: *"What is the smallest possible change that achieves the goal?"*
If the answer requires touching more than 2 files or more than ~30 lines, reconsider the scope.

### 3.2 — ONE SUBSYSTEM AT A TIME

Never modify multiple critical layers in a single patch. The subsystems are:

| Subsystem | Files |
|---|---|
| Process management | `odr/processManager.js` |
| Watchdog / failover | `appState.js` lines ~1441–1696 |
| Mux config generation | `odr/muxBuilder.js` |
| Command building | `odr/commandBuilder.js` |
| Service validation | `odr/validate.js` |
| State machine / CRUD | `appState.js` (rest) |
| API routes | `server/src/index.js` |
| Mux input stats (read-only) | `odr/dabmuxStats.js`, `/api/mux/stats` route |
| Frontend rendering | `web/app.js` |
| Frontend UI | `web/index.html`, `web/style.css` |
| Telegram notifications | `server/src/telegramNotifier.js`, `server/src/logger.js`, Telegram routes/UI |
| Build / packaging | `build/` |

**A bug fix in the watchdog must not also refactor the process manager.**
**A UI change must not also touch API route logic.**

### 3.3 — SURGERY PATCH MODE

- **Prefer targeted patch** over redesign.
- **Never rewrite a complete file** unless explicitly requested.
- Keep existing structure and patterns — if the code uses `Map`, keep `Map`.
- If a function has 5 arguments, don't change it to an options object without being asked.
- Do not rename variables, reorder functions, or reorganize imports incidentally.
- Do not convert callback patterns to async/await or vice versa.

### 3.4 — RISK ASSESSMENT (required before any edit)

Before modifying any code, mentally verify:

1. **Who calls this code?** (callers in index.js, appState.js, frontend)
2. **Who depends on this behavior?** (watchdog, metadata loop, frontend polling)
3. **Runtime impact?** (will this affect a live ON AIR broadcast?)
4. **Preset compatibility?** (does this change the preset JSON schema?)
5. **ON AIR impact?** (can this be called while mux is running?)

**If in doubt → preserve existing logic, add alongside rather than replace.**

---

## 4. ANTI-REGRESSION RULES

### 4.1 — Never delete without proof

- Do not remove code unless you can prove it is unreachable or superseded.
- Dead-looking code may be a safety net for edge cases (crash recovery, Pi timing, etc.).
- Prefer commenting out and explaining over deleting.

### 4.2 — API stability

- Never change an API route path (`/api/mux/start`, `/api/services/:id`, etc.).
- Never change a JSON response shape without updating all consumers.
- Never rename fields in `getState()` output without updating `app.js` render logic.
- The `/api/state` response is consumed by the frontend every 2.5s — breaking it breaks the UI.

### 4.2.1 — /api/state CONTRACT (CRITICAL)

`GET /api/state` is the frontend ABI (Application Binary Interface).

The frontend polls this endpoint every 2500ms and replaces the entire `STATE` object.
Any missing or renamed field is an immediate UI regression.

Rules:

- Existing fields MUST NOT be removed or renamed.
- New fields are allowed only if:
  - they are optional OR
  - they include safe defaults.
- Backend must always provide:
  - `muxRunning`
  - `muxStatus`
  - `settings.autoStart`
  - `services[]`
  - `runtime`
  - any field read by `web/app.js`.

If `/api/state` structure changes:
- Update corresponding tests.
- Verify frontend rendering still works after refresh() replacement.

Golden rule:
> Additive changes only. Never breaking changes.

### 4.3 — Preset format compatibility

- The preset JSON schema (`.json` files in `data/presets/`) is a de-facto external format.
- Never remove or rename existing preset fields.
- New fields must have safe defaults (backward compatible with old preset files).
- `validateService()` / `normalizePi()` outputs must remain stable — they determine process keys and MOT directory names.

### 4.4 — ODR command compatibility

- `commandBuilder.js` generates the exact CLI args passed to ODR tools.
- Any change here directly affects the DAB signal quality.
- Do not add, remove, or reorder flags without testing on actual hardware.
- Known constraints:
  - `-D` (drift compensation): VLC mode always for non-HTTP sources; on HTTP streams (VLC or GStreamer) only when the service opts in (`input.driftComp: true`, default off) — GStreamer without the opt-in never gets it (command unchanged)
  - `-G` flag = GStreamer mode (`-v` = VLC mode) — these are mutually exclusive
  - `-s 180` silence timeout is intentional (3 minutes before audioenc self-terminates)

### 4.5 — Before each modification

- Identify all frontend/backend dependencies of the changed code.
- Verify watchdog and process lifecycle impacts.
- Check if the change affects ON AIR services (can it interrupt a live broadcast?).

---

## 5. HIGH RISK AREAS

These modules must be modified with **maximum caution**. A bug here can interrupt a live broadcast or corrupt runtime state.

### 🔴 CRITICAL — `server/src/appState.js`

The entire broadcast control system. 1700+ lines. Contains:
- `startMux()` / `stopMux()` — the ON AIR on/off switch
- `_startService()` / `_stopService()` — per-service encoder lifecycle (ZMQ/EDI direct: early return, no encoder spawned)
- `_startWatchdog()` / `_stopWatchdog()` — crash detection and failover
- `_switchServiceUri()` — live failover between main and backup stream
- `_startMetadataLoop()` — DLS/SLS/DL+ update loop
- `getState()` — the single source of truth for the frontend

**Rules:**
- Never modify multiple sections in one patch.
- `_initRuntime()` is called at `startMux()` start — it resets ALL service runtime state. Do not call it elsewhere without understanding full impact.
- `getState()` must always return `autoStart` and every field the frontend reads from `runtime:`.
- The `_watchdogRunning` flag prevents concurrent iterations — **do not remove or bypass it**.
- The `_switchLocks` map prevents concurrent failovers per service — **do not remove**.
- `encWasAlive` is transition-based (alive→dead = 1 crash) — not tick-based. Do not simplify to tick-based.

### 🔴 CRITICAL — `server/src/odr/processManager.js`

Controls all ODR process spawning, killing, and crash recovery.

**Rules:**
- `spawn()` uses `detached: true` — always kill with `process.kill(-child.pid, signal)` (negative PID = process group).
- `pids.json` is written atomically (temp file + `renameSync`). Never use `writeFileSync` directly to `pids.json`.
- `cleanupOrphans()` uses `/proc/PID/cmdline` to verify process identity before killing (PID reuse protection).
- The `exit` event handler calls `procs.delete(key)` — `isRunning()` depends on this.
- Do not add synchronous blocking operations inside `spawn()` or `stop()`.

### 🟠 HIGH RISK — `server/src/odr/commandBuilder.js`

Generates exact CLI arguments for ODR tools. Any error here = silent audio failure or crash.

**Rules:**
- Do not reorder arguments — some ODR tools are position-sensitive.
- Preserve the `-v`/`-G` mutual exclusion logic.
- The `-D` flag (drift compensation) is excluded for HTTP sources unless `svc.input.driftComp === true` (per-service opt-in, VLC or GStreamer) — keep this guard.
- Test with `node --test server/tests/commandBuilder.test.js` after any change.

### 🟠 HIGH RISK — `server/src/odr/muxBuilder.js`

Generates the `.mux` config file consumed by odr-dabmux.

**Rules:**
- The `.mux` format uses `{ }` blocks, not YAML or TOML. Preserve exact syntax.
- For GSTREAMER/VLC modes: ZMQ port numbers (`tcp://127.0.0.1:{port}`) must match what audioenc uses.
- For ZMQ direct mode (`svc.input.mode === 'ZMQ'`): `inputproto zmq`, `inputuri "tcp://0.0.0.0:{port}"` — listens for external encoder.
- For EDI direct mode (`svc.input.mode === 'EDI'`): `inputproto edi`, `inputuri "udp://:{port}"`, `buffer-management prebuffering`, `prebuffering 20` — no zmq-buffer.
- Service ordering is by `ui.order` — this affects the DAB multiplex channel layout.

### 🟠 HIGH RISK — `web/app.js`

All frontend logic in a single 1800+ line file. No framework, no build step in dev mode.

**Rules:**
- `refresh()` replaces the entire `STATE` object — never assume `STATE` persists between calls.
- `render()` is called after every `refresh()` — it must be idempotent and fast.
- Service edit dialogs use `editingId` (null = new, non-null = edit mode) — don't confuse.
- PI normalization: always uppercase, 4 hex chars, with `0x` prefix.
- `streamDot(activeIsMain, hasUri, isOnAir)` logic: green only when `status==='RUNNING' && activeUri===svc.input.uri`.
- Do not add global state variables without considering their lifetime across `refresh()` calls.

### 🟡 MODERATE RISK — `server/src/index.js`

Express routes and startup sequence.

**Rules:**
- Auth middleware verifies signed cookies without running bcrypt on every request. Bcrypt is used only at login and credential changes.
- Never expose `data/.auth-secret`; signed sessions must remain `HttpOnly` and `SameSite=Strict`.
- Changing the stored username or password hash must invalidate existing sessions.
- The `mustChangePassword` gating blocks all sensitive endpoints until password is changed.
- `autoStart` uses a 2-second `setTimeout` after server listen — do not reduce this delay.
---

## 6. CRITICAL INVARIANTS

These are non-negotiable patterns. Breaking them causes runtime failures.

### File I/O
| Invariant | Rule |
|---|---|
| **Logs are append-only** | Use `appendFileSync`. Never `writeFileSync` to a log file. Never truncate. |
| **JSON writes are atomic** | Use `fsutil.writeJson()` (temp file + `renameSync`). Never `writeFileSync` directly to settings/presets. |
| **pids.json is serialized** | Use `_withPidsLock()` in processManager. Never write pids.json outside that lock. |

### Process management
| Invariant | Rule |
|---|---|
| **Process group kill** | Always `process.kill(-child.pid, signal)`. The negative PID kills the entire process group. |
| **Detached spawn** | Always `{ detached: true }` for ODR processes. This is what makes group kill work. |
| **Exit handler cleanup** | The `exit` event on child processes calls `procs.delete(key)`. `isRunning()` depends on this. |
| **PAD FIFO must exist before audioenc** | `mkfifo` is now synchronous (`execFileSync`). Do not revert to async spawn. |

### Watchdog
| Invariant | Rule |
|---|---|
| **Crash detection is transition-based** | `!encAlive && rt.encWasAlive` = 1 crash. `rt.encWasAlive = encAlive` at end of tick. |
| **Concurrent watchdog prevention** | `_watchdogRunning` guard. Never remove. |
| **Per-service switch lock** | `_switchLocks.has(lockKey)` prevents concurrent failovers for the same service. |
| **FAILOVER_CRASH_THRESHOLD = 1** | 1 crash before switching to backup. |
| **FAILOVER_STABLE_MS = 30000** | 30s of uptime to reset crash counter. |
| **headOk: HEAD then GET fallback** | HEAD fails (any reason including timeout) → try GET. GET 503 = stream alive (slot full). |
| **Stream checks in parallel** | Each watchdog tick checks every main / distinct backup URL of the watched services (direct inputs excluded) **at the same time** before the per-service loop (`checkStreams()`: unique URLs, `Promise.all`, a check that throws = false; result Map read as `okMain` / `okBackup`). A tick lasts as long as the slowest check (≤ 2 × 3 s, HEAD then GET). One after another, an unreachable address cost 6 s: 18 dead SomaFM services held each tick ~216 s (crashes seen minutes late, 'previous iteration still running' every 5 s). Failover rules unchanged. |
| **effectiveActiveOk** | `activeOk \|\| encAlive` — if encoder is alive, stream is OK regardless of HTTP check result. Applies to both main and backup. |
| **Audio probe encoder** | One `odr-audioenc -s 15 -o tcp://localhost:9099` per mux, no PAD/MTA. Checks main stream audio for return-to-main. Respects service input mode (VLC/GST). |
| **Probe guard** | `_probeRunning` flag prevents concurrent probe iterations. Never remove. |
| **Failover option** | `watchdog.switchToBackupOnSilence: false` ("Switch to backup on failure: No") forbids any automatic switch, crash failover included (`mayFailover`): the encoder restarts on the stream it was on. |
| **Backup keeps failing** | On the backup, `BACKUP_RETRY_MAIN_CRASHES = 2` stops in a row without a stable run (`backupRetryMainDue()`) → the watchdog switches to the main stream again (WARN log), even with *Back to main after* = 0; if the main fails, the usual crash failover takes the backup. Never with no distinct backup nor with *Switch to backup on failure: No*. |
| **Manual service restart** | Service dialog, General tab, ON AIR, service ON: red buttons *Restart on main* / *Restart on backup* → `POST /api/services/:id/restart` `{stream}` → `restartService()` = `_switchServiceUri` on the saved main / backup URI (a backup URL edited ON AIR while the service plays the backup restarts the encoder by itself — `setService`, backup removed → main —; edited while on main it is used at the next switch). The buttons refuse while a stream URL of the form is not saved, crash count and last error cleared; only this encoder restarts. Refused off air, service OFF, ZMQ/EDI direct, no backup saved, or a switch of the service running. Shown for sound cards too (*Swap* hidden only). |
| **Stream dots (display)** | Row dots main / backup (app.js): active stream green only when audio reaches the mux — orange while its dabmux input is `NoData` (a dead stream keeps GStreamer RUNNING ~20 s) or underruns rose in the last 30 s (`recentGlitch`, start-up excluded), orange 'Unstable' on WARNING as before. Backup not in use: red when `runtime.lastOkBackupMs` (watchdog check every 5 s while the encoder runs) is older than 30 s, not judged in the 30 s after Start nor while the encoder is down; grey otherwise. |
| **PAD column / player split (display)** | Services table column *PAD* = `dab.padSize` (`off` at 0, `—` for ZMQ/EDI); the number turns orange (`padRowWarning`) when the PAD is not sent (8 kbps, 16 kbps stereo HE-AAC v1) or a 12 kB cover takes longer than it stays on air (`logoEverySec`, max 60 s) — only for services that can send covers (JSON, or Stream + web cover) with the slideshow on. Same estimate as the form's PAD help (`padSlideEstimate`). Full player info line: `48 kbps (audio ≈ 40.0 · PAD ≈ 8.0)` (`plBitrateSplit`). The SLS cell is found by its class (`sls-cell`), never by a column index: adding a column moved the thumbnails before. |
| **Probe return delay** | The audio probe only takes a service on backup once `returnToMainAfterSec` has elapsed since `rt.lastSwitchMs`; `0` = no automatic return (same as the watchdog's own return path). |
| **ON AIR declaration** | `startMux()` declares ON AIR only if `mux:odr-dabmux` is still running after the 500 ms wait. `stopMux()` bumps `_muxGen`: a start in progress is cancelled (status `off`) instead of ending ON AIR. dabmux `onExit` treats any exit while `muxRunning` as a failure (code 0 too). Reason in the message: `dabmuxErrorLine()` (stderr, DEBUG only; `what():` may follow a piece of date); a port conflict is looked up in /proc/net once odr-dabmux is dead (`utils/portsInUse.js`) → 'port already used by another program (9607 MaXXima)'. `stopMux()` clears `muxRunning` at once but stops the processes for a few more seconds: `startMux()` first waits for a stop in progress (`_stopInFlight`) — a Start clicked then used to fail ('Process already running: svc:X:padenc', rolled back). A second Start during a start (double click, two tabs) gets the outcome of the start in progress (`_startInFlight`, log 'start: a start is already in progress') — it used to cancel the first one and its rollback stopped odr-dabmux: both failed, off air. |
| **Fewer stream checks** | `streamChecksDue()` decides which streams a tick checks (HTTP), per service: the stream on air while its encoder runs **never** (trusted: `effectiveActiveOk = activeOk \|\| encAlive`; the check was only load on the provider — a stream server, port 10443, banned our IP after 12-24 connections a minute); encoder down: every stream of the service every tick, as before (failure / switch decisions); encoder running: a stream not in use (backup, or main while on backup) every `STREAM_CHECK_IDLE_MS` = 15 s (backup dot red after 30 s without success: 15 + 6 + 5 < 30; return to main uses a result ≤ 15 s old). Results kept in `rt.streamCheck` {url: {ok, at}}; `lastOkMainMs` / `lastOkBackupMs` move only on a real check. Measured, 3 services: 124 → 6 outgoing connections a minute. |
| **Encoder stop reason / restart loop** | `encoderErrorLine()` keeps the last error-looking stderr line of odr-audioenc in `rt.encLastError` (shown under the ERROR badge of the row, appended to the 'encoder died' log line; cleared after `FAILOVER_STABLE_MS` or an input change). 'ran Ns' = real run time: the audioenc `onExit` (start and switch spawns) stores `rt.encExitMs`, `encoderRanMs()` stops the count there (tick time only when no exit time is known). `ENC_LOOP_CRASHES = 2` restarts in a row without a stable run → status `ERROR` (was RUNNING between restarts). Input changed while the encoder is down (restart loop): `rt.activeUri` is pointed at the new input, crash count reset and `encWasAlive = false` — the correction used to be ignored (the watchdog kept restarting the old input). |
| **Encoder restarts ON AIR** | Gain / drift / input changes go through `_restartEncoderLatest()`: when a switch of the service is running (`_switchLocks`), the restart waits for it (up to 10 s) and uses the config saved now — the lock used to skip the second restart. `_startService` stops padenc when audioenc fails to start. |
| **Encoder alive, no data in the mux** | Each watchdog tick reads the dabmux input states once (`_dabmuxInputStats()`: management port, read-only, same sub_N mapping as muxBuilder; null = port off / no answer → no action). An encoder alive whose input is `NoData` for `NODATA_RESTART_MS` (30 s) in a row, itself running ≥ 30 s (start-up prebuffering excluded), is stopped (`noDataRestartDue`, WARN log); the next tick counts it as a crash (usual backup / restart / ERROR loop). Skipped while a switch of the service runs (`_switchLocks`). `Silence` / `Unstable` never trigger it. Covers a blocked stream (GStreamer) that `-s 180` may never end — it stayed RUNNING until the mux was restarted (tester report after a package update). |
| **Underruns logged (log only)** | Same tick, every service ON (direct inputs too): `underrunReport()` logs a WARN `odr-dabmux input underruns: +N in M min (total T)` at most every 5 min per service when the dabmux counter rises; `underrunRise()` keeps the rise per tick in `rt.underrunEvents` [{ t, n }] (10 min, reset at Start, sent by `/api/state`): the ⚠ badge next to the PS name and the UNSTABLE tag read it, so both survive a page reload. First 60 s of each input ignored (prebuffering), a counter going back (dabmux restart) restarts the count. Never an action on the encoder. Web streams pausing ~1 s then catching up need a bigger ZMQ buffer (new stream services: 80 / 40 in the form). |

### Service identity
| Invariant | Rule |
|---|---|
| **PI format** | Always `0xXXXX` uppercase 4 hex digits. `normalizePi()` is the canonical normalizer. |
| **MOT dir naming** | `data/mot/{PI_UPPERCASE}/` — derived from PI code. Renaming a service's PI renames the dir. |
| **Process keys** | `svc:${svc.id}:audioenc`, `svc:${svc.id}:padenc`, `mux:odr-dabmux`, etc. Never change format. |

### Frontend state
| Invariant | Rule |
|---|---|
| **STATE is replaced on each refresh** | `getState()` must return every field the frontend needs. Missing fields = lost state. |
| **editingId** | `null` = new service dialog. Non-null = edit mode. Do not confuse. |
| **Polling interval** | Frontend polls `/api/state` every **2500ms**. Do not reduce (server load on Pi). |

### Build & deployment
| Invariant | Rule |
|---|---|
| **`__APP_VERSION__`** | Replaced by esbuild at build time. In dev mode, falls back to `package.json` version. |
| **Data directory** | Resolved from `DABCAST_DATA_DIR` env var, or `../data` relative to the binary. |
| **Port 9090** | Default port. 8080 = lighttpd — already in use on target systems. |
| **New system dependency = 4 places** | A program DABcast calls (socat, srt-tools, ffmpeg…) goes in `build/debian/control` (`Recommends`, never `Depends`: updates use `dpkg -i`), `install-tools.sh`, the apt list of the `Dockerfile` and the Sys. info components (`systemCheck.js`). Forgetting the Dockerfile = works with the .deb, missing in the container (socat, 2026-12). A feature needing the host system (sudo, systemd, a screen) checks `DABCAST_DOCKER=1`. |
| **500ms dabmod delay** | After dabmux start, wait 500ms before dabmod. Gives dabmux time to open its EDI port. |
| **odr-dabmod stop = SIGINT** | `DABMOD_STOP` (appState): odr-dabmod is stopped with SIGINT (clean shutdown, closes the SDR, ~0.1–1 s), SIGKILL after 4 s. SIGTERM killed it at once and left the HackRF in TX mode (TX LED on after Stop). Every other process keeps SIGTERM. |
| **HackRF = hackrf_transfer** | An `sdr` output with `device: 'hackrf'` and no extra args (`sdrUsesHackrfTransfer`) is driven like the legacy HACKRF chain: odr-dabmod `output=file` s8 → FIFO → `hackrf_transfer -x <txGain−14, 0-47> -a 1 -s <rate> -b 1750000` (`hackrfTransferGain`); `_localSoapy()` false for it. Tested on air: through SoapySDR, digital gain ≥ 2.4 gave reception errors and 8 no signal; odr-dabmod clipping its own s8 samples stays decodable (gain 8 = loud, a few errors). Other SDR devices keep SoapySDR. Apply now: digital gain and gain mode live (remote control, `gain mode fix|max|var`, any SDR output); DAB block / TX gain → `restartLocalModulator()` restarts odr-dabmod + hackrf_transfer alone (~2 s off air, dabmux and encoders untouched, `_modRestarting` keeps the watchdog and the crash logs quiet). Stop order (stopMux, restartLocalModulator): odr-dabmod first (SIGINT), then hackrf_transfer (it reads the end of the FIFO and closes the HackRF) — consumer first made odr-dabmod die of SIGPIPE, an ERROR line (alert) at each Stop. Check device while transmitting: 'HackRF in use by hackrf_transfer' (the device is busy, not missing). HackRF missing at Start (hackrf_transfer 'not found'): with another output ON (NETWORK mode) the mux stays ON AIR, the HackRF output alone fails (`_modState.failing`) and the watchdog retries the chain every 30 s (transmits once plugged in); HackRF alone / HACKRF mode → Start fails as before. New SDR output (app.js `netAdd`): 11D, FIX, digital gain 4 (server fallbacks in outputs.js unchanged: old files). Multiplex panel ON AIR: only the outputs ON are compared for the restart question (`onOutputsJson`) — deleting / editing an output OFF saves without restart. |

### Transmission chain invariants (DABMOD / RF OUTPUT)

The transmission chain order is intentional and timing-sensitive.

#### Startup order (HACKRF mode)

1. Spawn odr-audioenc + odr-padenc
2. Spawn odr-dabmux
3. Wait 500ms (dabmux must open EDI output)
4. Spawn odr-dabmod
5. Spawn hackrf_transfer

Rules:

- The 500ms delay is a runtime synchronization requirement.
  It is NOT a magic number to optimize away.
- ON AIR must not be declared until the required chain for the mode is alive.
- hackrf_transfer is the terminal RF process:
  - if it exits unexpectedly → transmission is considered failed.

#### Mode-specific invariants

- EASYDAB / EDI:
  - odr-dabmux output availability defines chain health.
  - EDI PFT/FEC is disabled by default. `ediPftEnabled` applies only to external
    EDI mode (GatesAir compatibility), never to the local HACKRF chain.
  - `ediTistOffsetSec` is also external-EDI-only; default `0`, GatesAir profile `5`.
- HACKRF:
  - dabmod + hackrf_transfer must both be alive.
- USRP1:
  - FIFO output must be ready before mux start.

Never reorder chain startup without real hardware validation.
---

## 7. CHANGE WORKFLOW

Before writing any code, follow this sequence:

### Step 1 — Read before editing
- Read the full function/class you intend to modify.
- Read its callers (use Grep to find all call sites).
- Understand the current behavior completely before proposing a change.

### Step 2 — Explain the plan (3–5 lines max)
Describe:
- What you are changing and why
- What you are NOT touching
- What potential side effects exist

### Step 3 — Minimal modification
- Write the smallest change that achieves the goal.
- Do not add error handling for impossible cases.
- Do not add logging beyond what is necessary.
- Do not add configuration options for things that should be fixed.

### Step 4 — No unsolicited improvements
- Do not refactor adjacent code that works.
- Do not add docstrings/comments to code you didn't change.
- Do not rename variables that are already clear.
- Do not convert sync code to async or vice versa.
- Do not add type annotations or JSDoc to existing code.

### Step 5 — Verify tests
After any backend change: `node --test server/tests/`
All 295 tests must pass. If a test fails, fix the code (not the test) unless the test is demonstrably wrong.

## 7.1 — RELEASE & ROLLBACK POLICY

DABcast runs on real broadcast hardware.
Any deployment must be reversible.

Rules:

- Changes touching these files MUST be easily revertable:
  - appState.js
  - processManager.js
  - commandBuilder.js
  - muxBuilder.js

- Avoid irreversible runtime migrations.
- If changing runtime file formats or behavior:
  - preserve backward compatibility
  OR
  - provide automatic migration + fallback.

### Pre-deployment safety checks (real hardware)

Before deploying:

- Start mux → stop mux → repeat 3 times.
- Simulate encoder crash and verify watchdog behavior.
- Verify ON AIR transitions correctly.
- Confirm logs remain append-only.
- Verify no unexpected CPU spikes on Raspberry Pi.

Golden rule:
> A safe revert must always be possible.

## PERFORMANCE RULES (Raspberry Pi Safety)

DABcast must remain lightweight on Raspberry Pi hardware.

Rules:

- No blocking filesystem operations inside periodic loops:
  - watchdog
  - metadata loop
  - frontend polling handlers
- Complexity must remain O(N services).
- Avoid large object allocations inside render loops.
- Do not increase polling frequency.
- Avoid unnecessary JSON serialization in hot paths.

If performance impact is uncertain → keep existing implementation.
---

## 8. WHEN IN DOUBT

```
IF you are uncertain about a behavior → PRESERVE the existing behavior
IF a change seems risky → ADD alongside, don't REPLACE
IF two approaches seem equal → choose the one touching fewer lines
IF a pattern exists in the codebase → follow it, don't introduce a new one
IF a test would break → the change is probably wrong
IF it requires touching >2 files → reconsider scope
```

Do NOT ask for confirmation unless the change is structurally major (schema change, new dependency, new API endpoint pattern). Minor behavior decisions should be resolved by defaulting to the most conservative option.

## 8.1 — NO SILENT BEHAVIOR CHANGES

Runtime behavior changes must never be implicit.

If a change modifies behavior:

- Explicitly state it in the explanation.
- Add or update a test when possible.
- Preserve previous behavior as default when feasible.

Forbidden:

- Hidden logic changes without documentation.
- Silent modification of watchdog or failover behavior.
- Changing default flags passed to ODR tools without explicit mention.

---

## 9. PRE-EDIT CHECKLIST

Before writing any code modification:

- [ ] I have read the full function/section I am changing
- [ ] I have identified all callers of this code
- [ ] Change is minimal (< ~30 lines changed per logical unit)
- [ ] I am only touching ONE subsystem
- [ ] No global refactor triggered by this change
- [ ] Existing behavior preserved for all current inputs
- [ ] Runtime safe: will not interrupt a live ON AIR broadcast
- [ ] API shape unchanged (or backward compatible)
- [ ] Preset JSON format unchanged (or backward compatible)
- [ ] ODR command arguments unchanged (or verified safe)
- [ ] `getState()` still returns all required fields
- [ ] Tests still pass (`node --test server/tests/`)

---

## 10. PRE-ANSWER CHECKLIST

Before submitting any response involving code:

- [ ] Explained exactly what changed (not just why)
- [ ] Confirmed why the change is safe
- [ ] Listed potential side effects (even if minimal)
- [ ] Confirmed no unrelated code was touched
- [ ] Tests pass (or explained why they don't apply)

---

## 11. KNOWN GOTCHAS

These are non-obvious behaviors that have caused bugs in the past:

| Area | Gotcha |
|---|---|
| **Frontend refresh** | `refresh()` replaces ALL of `STATE`. Any data not in `getState()` is lost immediately. |
| **autoStart checkbox** | `getState()` must include `settings.autoStart` or the checkbox unchecks after mux start. Shown as the *Start mux at boot · ON/OFF* button of the Multiplex summary line (`#muxAutoStartBtn`, app.js `renderAutoStartBtn`): saved at once with `PATCH /api/settings {autoStart}` (no restart); the panel keeps a hidden `#m_autostart` in step, sent by its Save as before. |
| **PI normalization** | Strip `0x` prefix, uppercase, pad to 4 chars. `0xf9a3` → `0xF9A3`. |
| **headOk + Icecast** | Many Icecast servers reject HEAD with 400/405/501. Always fall back to GET. 503 = stream full = alive. |
| **Drift compensation** | odr-audioenc's help says `-D` is for ALSA / VLC, but its 3.6.0 code applies it to every input, GStreamer included (one setting, read in the main loop from the queue every input fills; queue = 32 encoder blocks ≈ 1.9 s HE-AAC / 3.8 s LC at 48 kHz: overruns drop blocks, missing samples are expanded). Checked: `-G <url> -D` runs, output paced at real time; side by side on a stream 0.5 % slower than real time (20 min): GStreamer without -D = an underrun burst of ~197 (≈ 4.7 s gap) every ~6 min, with -D = 0 underrun, dabmux fill steady. Off by default for HTTP streams (has caused desync in VLC mode); `input.driftComp: true` ("Drift compensation (-D)", Audio tab, shown for VLC and GStreamer) turns it on per service for a source whose clock runs slow/fast — symptom: `inputZMQ sub_N input empty` every few minutes. ON AIR, changing it restarts only this service's encoder on its active stream (same in-place restart as a gain change, VLC and GStreamer). |
| **GStreamer mode** | `-G` flag. Incompatible with the `-L`, `-C` VLC flags. Never mix. `-D` only with the service's opt-in (`input.driftComp`). |
| **Process group kill** | Use `process.kill(-pid, signal)` (negative). `child.kill()` only kills the direct process. |
| **encWasAlive** | Set to `true` in `_startService()` for encoder modes. For ZMQ/EDI direct modes, set to `false` (no encoder). |
| **Sound card source (ALSA)** | `input.mode === 'ALSA'`, `input.uri` = ALSA capture device (`plughw:CARD=<id>,DEV=<n>` from *Detect* = `GET /api/audio/devices`, read-only `/proc/asound`; stable across USB order). commandBuilder passes `-d <device> -D` (drift compensation always: a card clock never matches the DAB clock), no `-v`/`-G`/`-L`/`-C`. Silence: `-s` = the service's *Silence threshold* (`watchdog.silenceThresholdSec`, 30 s suggested by the UI, min 5) instead of the fixed 180 s of the streams. Backup = a web stream (http/https), played with `input.backupMode` (GSTREAMER default, or VLC; `inputModeFor()` in commandBuilder picks the player per URI, '' = same as main for stream services) — silence or a missing card → encoder exits → usual crash failover; the audio probe reads the card (`buildProbeCommand` `-d`) to return to it after *Back to main after*. One device per service, refused by the server too (`_checkSoundCard()` in setService / addService / upsertService). `backupMode` is kept by the three input normalizations of appState (load, add, setService; applied at the next switch). postinst adds the service user to the group `audio` (`/dev/snd`), never fatal. *Check* = `POST /api/audio/check` (read-only `/proc/asound`: card exists, can record, all substreams busy); the form warns before saving a card the server does not have. |
| **AES67 source** | `input.mode === 'AES67'`, every stream parameter in `input.uri` = `aes67://<multicast 224-239.x.x.x>:<port>?format=L24\|L16&rate=44100\|48000\|96000&channels=1\|2[&iface=<nic>]` (port 5004, L24, 48000, 2 when absent) — no new preset field, a change ON AIR restarts the encoder like any input change. `parseAes67Uri()` (commandBuilder) is strict: the values go into the GStreamer pipeline (validate.js refuses anything else). odr-audioenc `--gst-pipeline=udpsrc address=… port=… [multicast-iface=…] ! application/x-rtp,media=audio,clock-rate=…,encoding-name=L24,channels=… ! rtpjitterbuffer ! rtpL24depay ! audioconvert ! audioresample` instead of `-G`/`-v`, no `-D`, `-s` = silence threshold (as a sound card). Watchdog unchanged: not an http URL → headOk false (as ALSA), silence → encoder exits → crash failover to the web backup (GStreamer by default, `inputModeFor`), the audio probe reads the AES67 stream to return. Form: address:port in the main field + Format / rate / channels / interface row (`f_aes67_*`), composed into the URI at save. Tested with a local `rtpL24pay`/`rtpL16pay` multicast sender (gstreamer1.0-plugins-good). PTP clock not followed (no -D in GStreamer mode): watch underruns over long runs. |
| **Anti-dropout buffer** | `input.dropoutBufferSec` (Advanced buffers card, 0 / absent = off = old presets, command unchanged; new services: 15 s in the form (app.js, server fallback stays 0); 2-120 s; web streams only — http(s) main or backup, HLS included; never ZMQ / EDI direct, sound card or AES67 main). `streamBuffer.js`: ffmpeg reads the stream (`-reconnect*`, `-rw_timeout 6 s`, small probe for Icecast: joined mid-stream an MP3 took ~6 s to its first audio at each reconnection with the default probe), PCM kept in RAM (192 kB/s, never on disk: SD card), written at the system-clock pace into `runtime/<PI>.pcm` (FIFO, mkfifo sync) read by `odr-audioenc -i <fifo> -f raw` (`buildAudioEncCommand({ dropoutFifo })`: no `-G`/`-v`/VLC options/`-w`). One **worker thread** for every service (its own event loop: the audio pace never waits for the main thread), one ffmpeg per buffered service, not in processManager / pids.json. Reconnection = a jump in the programme (Aurelien: 'a jump now and then rather than silence'): first 150 ms decoded after it dropped (`SEAM_SKIP_MS`: HE-AAC / SBR start-up swoosh heard on some reconnections), 30 ms fade out / in, INFO 'stream reconnected after N s without audio — covered…' (as 'reader stopped, reconnecting' and test cuts: nothing lost on air, no alert); WARN only when the buffer was empty or ran dry. Level kept on target by reading ±0.5 % slower / faster (32-tap windowed-sinc, pass-through within ±0.25 s) — refills after a drop, absorbs clock drift; below half the target up to 1.5 % slower (`REFILL_SPEED`, ≈ 0.9 s regained a minute instead of 0.3), more than max(2 s, target / 4) above it up to 1.5 % faster (a Pi stayed at 22 s for 15 s with +0.5 %: the ring holds target × 1.5 + 1 s, beyond that the oldest audio is skipped); speed changes 0.05 %/s at most. Empty buffer with the stream down (or no audio 12 s after the encoder opened the FIFO) → FIFO closed → odr-audioenc reads EOF and exits → usual watchdog path (backup, restart, ERROR loop). appState: `_dropoutFifo()` before each odr-audioenc spawn (`_startService`: on air after min(buffer, 20 s), below the 30 s NoData rule; `_switchServiceUri`: same stream = buffered audio kept — gain change, crash restart —, new stream = on air after 3 s); `_stopService` / Stop stop it; changed ON AIR → encoder restarted in place (as a gain change). Metadata: ICY title written to the .mta file by the buffer when its audio goes on air; JSON / PUSH / XML / FILE text delayed by the buffer level (`_dropoutDelayed`, end of item shifted too). `rt.dropout` (additive, `/api/state`): level, state, speed, reconnections, last drop → row 'buffer N s' (orange when low / empty / stream down), service info, dialog line. Test ON AIR: `POST /api/services/:id/dropout-test` {kind 'stall' (N s of the stream discarded) \| 'drop' (connection cut)}, buttons in the dialog. Not yet measured on a Pi (CPU, real odr-audioenc / dabmux). |
| **HLS stream (.m3u8)** | An http(s) URL whose **path** ends in `.m3u8` (main or backup, GSTREAMER or VLC service) is read by ffmpeg instead of odr-audioenc's own player: `buildAudioEncCommand` / `buildProbeCommand` return `/bin/sh -c 'ffmpeg -nostdin -loglevel error -re -i "$url" -vn -ac <ch> -ar <rate> -f s16le - \| odr-audioenc "$@"'` with `-i - -f raw` (no `-G`/`-v`, no VLC `-L`/`-C`/`-D`) — `isHlsStream()` / `hlsCommand()` in commandBuilder. The URL is an argument (`$1`), never in the script text. One process group (stop = group kill, crash = audioenc / sh exit, ffmpeg dying = EOF → audioenc exits → usual watchdog path); the cmdline holds `odr-audioenc` (orphan cleanup). Why: GStreamer's `hlsdemux` (and VLC) stop after ~15 s on some playlists — KTO Radio repeats `#EXT-X-KEY:METHOD=NONE` before each segment, every playlist reload failed ('Could not update playlist'), restart loop. `-probesize 100000` (also for HLS in the anti-dropout buffer): streamABC segments carry a data track (Apple ID3 timestamps) ffmpeg cannot identify, and with its default 5 MB no audio came out for minutes (MNM Hits). A `.m3u8` copied from a browser may hold a listening session (`/hls/<session>/`) that skips segments once old (gaps of 4-20 s): use the station's fixed address. `-re` = real-time pace (odr-audioenc reading a pipe encodes as fast as data comes). Measured (13 services, M2 test): KTO ffmpeg 1.7 % + audioenc 5.6 % of a core vs 14.1 % for a GStreamer stream service. Behaviour change: **every** `.m3u8` URL now goes through ffmpeg (was GStreamer / VLC); `m3u8` only in the query string = unchanged. ffmpeg is a `Recommends`: missing → 'ffmpeg: not found', restart loop. `odr-audioenc` is found in PATH on this path (`odrBinDir` not applied, empty by default). |
| **EDI/TCP direct input** | `input.ediTransport` `'udp'` (default; absent = old presets, `.mux` byte-identical) or `'tcp'`: `inputuri "tcp://0.0.0.0:<port>"` — odr-dabmux **listens**, the external encoder connects (`odr-audioenc -e tcp://<mux>:<port>`) and may reconnect. Locked ON AIR (in the .mux, like the buffers; `f_edi_transport` in `MUX_RESTART_FIELDS`). Form row shown for EDI only. |
| **EDI prebuffer > buffer = frozen mux** | odr-dabmux 5.1.0 (`src/input/Edi.cpp`, `readFrame`): `over_max = m_frames.size() - prebuffering` is unsigned; with prebuffering > buffer it goes below 0 and `while (over_max--)` never ends: every service off air, process alive at 100 % of a core (nothing sees it as a crash). Reproduced with 20 / 40 and 40 / 45 (UDP), 20 / 40 (TCP). 20 / 80 never ends its prebuffering (silent service). Fine: prebuffering ≤ buffer, ZMQ input 20 / 40. muxBuilder writes `buffer` = 2 × prebuffer for such settings (old files), the form refuses them for every input type (ZMQ does not freeze, but drops frames and gains nothing). Form: menu *Buffer / prebuffer* (`f_bufsel`, 40 / 20 … 240 / 120, prebuffer = half) fills `f_zbuf` / `f_zpre`, still the fields saved and compared; any other pair = *Custom…*, which shows them (`syncBufSel`). New service: 80 / 40 for a web stream (+ anti-dropout 15 s), 40 / 20 for ZMQ / EDI direct. |
| **Frozen odr-dabmux alert** | `muxAlive.js` + a 10 s timer in index.js (ON AIR, modes of the player): short connection to the ETI monitoring output (`easyDabOutput.netPort`); connected but no byte within 3 s, for 30 s in a row → one ERROR line (scope `mux`, alerts) and `/api/state` `muxFrozen` (additive) = red *Multiplex* alarm; first frame again, also after a Stop / Start → recovery line. Port not reachable = cannot tell, no alert. **Alert only**: nothing is restarted. The management port is no sign: a frozen dabmux still answers `values` there (measured). An odr-dabmux that exits was already reported ('odr-dabmux crashed'). |
| **ZMQ/EDI direct mode** | `svc.input.mode === 'ZMQ'` or `'EDI'`: no audioenc/padenc spawned, watchdog skips these services, `rt.activeUri = null`. Service form (`syncCodingDirect`, app.js): codec, sample rate, channels, PAD and slideshow greyed (values kept) with an orange note beside *Encoding*, the card kept folded (`fold-locked`; summary = bitrate, protection, CU); bitrate and protection hidden there (shown in the Audio source tab only, `f_direct_*` copied to / from `f_bitrate` / `f_prot`); the saved slideshow value is still written into the .mux (announcement only). |
| **MOT dir on PI rename** | Changing `svc.id` (PI code) renames the MOT directory. Runtime references must follow. |
| **Port conflicts** | 8080 = lighttpd — already in use on target systems. Default port is 9090. |
| **editingId** | `null` in service dialog = creating new. Do not initialize to `undefined` or `''`. |
| **_watchdogRunning** | If a watchdog iteration takes >5s (slow Pi + many services), next tick is skipped. Normal behavior. |
| **pkg binary paths** | `typeof process.pkg !== 'undefined'` detects binary mode. Paths are relative to binary, not cwd. |
| **DLS file write** | Use `writeTextFileAtomicIfChanged()` (in dlplus.js) to avoid unnecessary writes to the runtime dir. |
| **dablin -s flag** | Do NOT pass `-s <serviceId>` to dablin — causes immediate exit if SId format doesn't match. Let dablin auto-select first service. |
| **WARNING status** | Set when `!activeIsMain && consecutiveCrashes > 0` (backup unstable). Cleared when `effectiveActiveOk && !backupUnstable`. |
| **Metadata loop periods** | `metadata.intervalSec` ('Refresh (sec)', JSON tab) only paces URL modes (JSON / XML / FILE). STREAM (local ICY file) and NONE use `META_LOCAL_INTERVAL_SEC` (5 s). Any `metadata` patch resets `rt.lastMetaUpdateMs` → applied at the next 1 s tick. Mode NONE honours `defaultDlsAllowed`. ZMQ/EDI direct inputs are skipped by the loop (DLS/DL+/SLS from the remote encoder). Log lines (JSON / PUSH): `fetch URL OK` (DEBUG, every tick) is no longer written (commented out); the result line `artist=OK title=OK cover=…` (INFO) only when it changes (`rt.jsonLogSummary`, reset by `empty response from URL` / `json parse failed` so the recovery is logged, and at Start) — written at every tick it made ~2 MB a day per JSON service and pushed errors out of the Log panel. Log only: DLS, covers and the metadata status in the UI unchanged. |
| **Cover download failure** | `_updateMetadata` (JSON mode): a failed cover download / conversion removes `cover.jpg` (logo back on air, never the previous track's cover with the new title) and leaves `rt.currentSlsUrl` unset so the next ticks retry; after 3 failures for the same URL (`rt.coverFailUrl` / `coverFailCount`) it is given up. The no-cover cleanup always sets `rt.currentSlsUrl = null`. Log: `_downloadImage(url, dest, svc, what)` writes one line of the station, `svc:<id>:meta` `[err] <logo \| cover (JSON) \| cover (push) \| cover (web)> download failed: <HTTP 400 \| no answer within 5 s \| ENOTFOUND> (<site>)` — WARN for an HTTP answer, ERROR for a network failure as before (one per 5 min per station and kind: logger dedup of ERROR lines in `:meta` scopes) —, the address itself in a DEBUG line only; a 404 repaired by the `%3F` retry is no longer logged. Recent events (ui-new.js `PHRASES`) shows it as 'Logo: download failed · HTTP 400' with the station name. |
| **Station logo retry (slsUrl, non JSON / PUSH)** | A logo URL that fails to download is retried after 1 min, then 2, 4… up to 1 h (`slsRetryDue` / `noteSlsFailure`, `rt.slsFail` {url, fails, retryAtMs}, INFO 'logo retried in N min'), instead of at every metadata tick (a 404 logo was asked for every 5 s all day). A new address is tried at once; success clears `rt.slsFail`; Start resets it (runtime). Manual download routes unchanged. |
| **Web cover (Stream ICY / JSON)** | `metadata.coverLookup: 'web'` (Metadata tab, 'Cover from the web', shown in Stream (ICY) and JSON API modes; **JSON**: only when the JSON gives no cover URL, searched inline with the JSON artist / title (`lookupCover`, cached; error → no new search for 60 s, `rt.webCoverRetryAt`), the URL found then follows the usual JSON cover path (download / new track / end of item / failures), status 'cover ✓ (iTunes)'. **Stream (ICY)**: absent / '' = off = old presets, previous behaviour). `_streamWebCover()` (appState, called by the STREAM branch of `_updateServiceMetadata`) splits the ICY title on the first " - " and asks `coverLookup.js`: iTunes Search API, then Deezer (`api.deezer.com/search`, `artist:"…" track:"…"`), both keyless; a result counts only when artist AND title match (`namesMatch`: accents, (…), feat., leading 'The', main artist) — no match = logo. Background promise (the metadata loop never waits for the web), one search at a time per service (`rt.webCoverBusy`), `rt.webCoverWanted` re-checked before writing so a slow answer never puts an old cover with a new title; the previous song's cover is removed as soon as the title changes. Cache in memory (hit 24 h, miss 6 h, 300 entries); both services unreachable = not cached, retry after 60 s. Cover → same `_convertToSlide` (320x240, edge-colour bands) and `logoEverySec` rotation as JSON covers; the non-JSON `cover.jpg` cleanup skips this mode. Album covers belong to labels: off by default, the station decides (tooltip). **Test cover**: Stream (ICY) button under the option (`/api/streams/test` title → `POST /api/metadata/test/webcover`, read-only, same `lookupCover` + cache) and the JSON 'Test cover' searches the web when the JSON gives no cover and the option is on. SLS thumbnail load error (cover replaced between two refreshes) → `rot.key = ''`: list read again at the next refresh, else it stayed hidden ('no slide') until the title changed. |
| **Title junk codes** | Some stations append codes to their titles (`Barcella - Ton e-toile +l [7l3B]`). `stripTitleJunk()` (dlplus.js) removes, from the end only: a `[code]` of 2–12 letters / digits with at least one digit and one letter, a ` +x` token (1–2 letters / digits) and a `+x` glued to the title (one lower-case letter: `Starburster+l`). Kept: `[Live]`, `[Remix]`, `[2019]`, `[2019 Remaster]`, `(Radio Edit)`, `C+C`. Applied to the artist / title of every web cover search (`lookupCover`: ICY, JSON, PUSH, Test cover) and to the Stream (ICY) DLS (appState STREAM branch); other modes' DLS unchanged. `namesMatch` also accepts titles and artists equal once spaces are ignored (`ton e toile` = `ton etoile`, accent lost upstream; `Fontaines DC` = `Fontaines D.C.`). |
| **End of item (JSON)** | APIs often keep returning the last song during ads. Same rules for every station, no setting needed: start / duration / type are read from configured keys or from usual fields next to the title (`findNearTitle`). Duration known → over at start + duration + 15 s (any item, a 2 h show keeps its logo). Duration unit: from the field name when it tells it (`durationUnitOf`: `…InSeconds` / `…_seconds` = s, `…Ms` / `…_ms` = ms), else values > 3600 = ms (radiofg.com `"durationInSeconds":"3651"` was read as 3.6 s → default DLS after ~20 s). Else by type (`classifyItemType`): ad/jingle → over at once; song → capped at `trackMaxMin` (default 8, 0 = never); show / talk / unknown → never cut (previous behaviour). Over = default DLS + no cover (logo back on air) until the title changes. |
| **JSON list announcing the next item** | Some APIs put the coming song(s) first in a list of timed items (Fun Radio `/ws/live/<id>/last-tracks`: `[next, (next), current, previous…]`, `startDate` / `endDate` in ms; the next song is added as soon as the current one starts). `onAirItemKeys()` (appState): when the item of the key's first list index (`0` in `0.title`) has a start time **in the future** (`startDate`, `start`, `playedAt`… = `SIBLING_NAMES.start` + `startdate` / `start_date` / `starts_at` / `begin`; ms, s or ISO), every key pointing into that list (artist, title, cover, DLS text, start, duration, type) is moved to the item that started last (start ≤ now); a gap between two songs keeps the last one started. Any other case (no list index, no start field, item already started, nothing started): keys unchanged = previous behaviour — checked live on the 22 JSON APIs of the existing presets: 21 unchanged, only Fun Radio Anthology moved. Used by the metadata loop (JSON mode; PUSH data is not a list) and by the **Test** / **Detect keys** buttons (`/api/metadata/test/json`, `/api/metadata/detect/json`: values shown = what goes on air, suggested keys stay `0.…`). Keep `0.artist` / `0.title` for such feeds (`1.…` would show the previous song while no next one is announced). Depends on the server clock (NTP). |
| **JSON feeds: JSONP and HTML entities** | `parseJsonFeed()` (utils/jsonKeys.js): `JSON.parse` first (every feed that worked reads the same); on failure a JSONP wrapper `callback({...});` is removed and parsed again; neither = the same parse error as before. `decodeHtmlEntities()`: artist, title and the 'DLS text key' text of JSON feeds (and PUSH, same path) — `&amp;` `&#39;` `&#x27;` `&eacute;`…, escaped twice decoded too; a lone `&` (R&B) and unknown names stay. Cover URLs are not decoded. Used by the metadata loop and the Test / Detect keys routes. Checked on the 20 readable JSON APIs of the existing presets: text unchanged (none sends entities or JSONP). |
| **Metadata push API (mode PUSH)** | Metadata tab *Push (API)* (`metadata.mode 'PUSH'`): the playout sends the item, nothing is polled. `GET\|POST /api/push/:id` (`:id` = service id or PI; query, form or JSON: `artist`, `title`, `dls`, `cover` http(s) URL, `type`, `duration` s) and `POST /api/push/:id/cover` (picture as the body, or the file of a multipart/form-data upload, any field name — C# `MultipartFormDataContent` `slide_file` as for EncoderManager's `/api/setSLS` (`multipartFile`); JPEG / PNG / WebP checked on the bytes, ≤ 3 MB). Defined **before** the session middleware: auth = keys in `data/.metadata-push.json` (0600, `/data` refuses dotfiles, never exported nor in the diagnostic): `key` = key for all services (the original single key, kept: existing installations unchanged) and `services[<id>].key` = key of one station, accepted **only** on that station's URL (`pushKeyAllows`); renewing a station key leaves the other stations and the key for all untouched, renewing the key for all keeps the station keys; PI rename moves the station key (PATCH route, `renameServicePushKey`), service delete removes it ( `X-API-Key`, `Authorization: Bearer` or `key=`, constant-time compare, 20 wrong keys / 15 min per IP, `key=` masked in the request log). Keys: `GET/POST /api/metadata/push-key` (session; no `service` = key for all, `service=<id>` (query or body) = that station's key, `DELETE ?service=<id>` revokes it; shown once when created, then `…last4`). UI (Metadata tab, Push): *Create key for this station* (saved service only) and *Create key for all stations*. `pushMetadata()` / `pushCover()` (appState) keep the last item in `_pushedMeta` / `_pushedCovers` (memory, survive Start / Stop, not a restart) and reset `lastMetaUpdateMs` (on air ≤ 1 s); refused (409) when the service is not in PUSH mode. The metadata loop runs it through the **JSON path** with fixed keys (`PUSH_META_KEYS`: the service's JSON keys are ignored): DL+, `dls` free text, cover conversion / logo rotation, end of item by type / duration (`start` = push time), web cover when none is sent. A push = the whole item (no cover → logo until a cover file is pushed for it; for `PUSH_COVER_WAIT_MS` (4 s) after an item without cover `_airChoice` puts nothing on air instead of the logo, so the logo does not flash between the item and its cover file — it did even with *send the logo every* = 0); cover file token `push:<n>` written from memory, never downloaded. |
| **JSON feeds / Detect keys** | The JSON URL is read with `META_JSON_TIMEOUT_MS` (8 s, appState; other `_fetchText` calls keep 2.5 s): radioradio.es takes 3-7 s per HTTPS handshake → 'empty response from URL' every tick with 2.5 s. `_fetchText()` also reads Server-Sent Events feeds (`text/event-stream`, never-ending, e.g. lorfm.com/ws/metas): it returns the data of the first event and closes. 'Detect keys' (`POST /api/metadata/detect/json`, read-only) suggests artist / title / cover keys with `utils/jsonKeys.js` (current item over history / next, artist + title in the same object, track cover over station logo). Empty keys are saved empty (the loop uses `artist` / `title` / `slide` for an empty key). |
| **Artist / title split (loose dash)** | `parseNowPlaying()` (DL+ of a plain DLS: Stream ICY, FILE, XML) and `splitArtistTitle()` (web cover) split on " - " first, then `splitLooseDash()` (dlplus.js): a spaced en / em dash, else the first dash spaced on one side only (`B movie- Nowhere girl`, `B movie -Nowhere girl`). A dash with no space is never a separator (Jay-Z, a-ha, Anti-Hero: no DL+ rather than a wrong artist). Split → the DLS goes on air rewritten as `Artist - Title` with its tags (as before for " - "). |
| **JSON DLS text key** | `metadata.dlsKey` (optional, field 'DLS text key', JSON mode only; empty / absent = old presets = "Artist - Title"). Text found → sent as it is as DLS; the artist / title of the feed only place the DL+ tags in it (`buildDlPlusForText` in dlplus.js: exact case then any case, positions in characters of the EBU Latin text odr-padenc sends (an accent = 1, never UTF-8 bytes), length marker = length − 1 (TS 102 980; `tagLine()`, same for "Artist - Title"), text cut to `dlplus.maxLen` first, a name not found or cut gets no tag, none found = plain DLS). Never the " - " split on that path (`_writeDlsFile(svc, text, tags)`; without `tags` the old split applies). Empty text under the key → "Artist - Title". The DLS file is rewritten when the text or its artist / title change (`rt.currentDlsTags`). What was really tagged goes to `runtime.dlplusTags` ({ artist, title } as written in the text, null otherwise): 'On air now' and the player show it (`dlplusParts()` in app.js), else they split the DLS on " - " as before. Not proposed by 'Detect keys' (most feeds have none; a wrong guess would replace "Artist - Title"). |
| **On-air slides (`mot/<PI>/air`)** | odr-padenc's `-d` is `mot/<PI>/air`, not `slide/`. `_syncAirSlides()` (at `_startService` and after each metadata tick) copies there either `cover.jpg` alone (a track cover exists, JSON mode) or every image of `slide/` except the cover. odr-padenc has no priority option: with logo + cover in its dir the logo replaced the cover within seconds. `slide/` stays the source of truth; temp files go in `mot/<PI>/`; on error `-d slide/` (previous behaviour). `rt.airSlides` = what is on air (slide/ names). **On-air file names are versioned** (`cover__v<mtime><size>.jpg`): odr-padenc fingerprints a file at scan time (name, size, mtime → MOT TransportId) but reads it later, so a file replaced under the same name went out with the TransportId of the previous picture and receivers mixed both (garbled slides). Never copy a new version over an existing air file name; a deleted file is simply skipped by odr-padenc (never fatal). odr-padenc also restarts its numbering at 0000 on every start (ODR-PadEnc issue #23): the first slides after an encoder restart can still be garbled on receivers that stayed tuned. `metadata.logoEverySec` (default 40, 0 = cover only): during a cover, one logo (in turn) replaces it every N s for its estimated send time (size / (PAD × 24 B/s) + 4 s, min 6 s); a new cover goes first and restarts the count (`_airChoice`). `metadata.logoRotateSec` ('Time between logos', absent / 0 = every logo in the air dir as before; new services: 20 s in the form): no cover on air and ≥ 2 logos → one logo at a time, the next after N s (never before its send time, `slideSendMs`), checked every second; covers unchanged; odr-padenc keeps `-s 1`, nothing restarted. |
| **SLS slides = JPEG 320x240** | odr-padenc sends every file of `mot/<PI>/slide/`. Anything written there must go through the conversion of `slideImage.js` (`convertToSlide`, used by `_convertToSlide` in appState and `convertToSlideFile`/`writeSlideImage` in index.js). Square pictures get side bands instead of black: each band row takes the running per-channel median (±60 rows) of the picture's edge on that row (`composeSlide`), so plain backgrounds and gradients continue seamlessly while a small shape touching the border does not streak; top / bottom for wide pictures; transparency flattened on black; PPM read with `-depth 8` (Q16 builds). `regenerateBandedLogos()` (index.js, once, marker `mot/.slide-bands-v3`) re-converts pre-1.7 logos: from `original/` if present, else `removeBlackBands()` crops the symmetric black bands (+8 px inset = one JPEG block against blending; v3 restarts from `original/bands_<name>` when v2 already ran; logos with a real black background are left alone) — previous file kept as `original/bands_<name>`: an unconverted 300x300 PNG weighs 50-110 kB = 30-80 s to send with a 58-byte PAD (5-15 kB once converted). `repairSlides()` converts non-conforming `*.jpg` at start-up (before autoStart), originals kept in `mot/<PI>/original/`. Temp files go in `mot/<PI>/`, never in `slide/`. |
| **Page loading (thumbnails, gzip)** | `runtime.airSlideVersions` (additive, `_syncAirSlides`: `{ 'cover.jpg': '<mtime><size>' }`, `slideVersion()` of slideImage.js, same version as the on-air file names) → thumbnails ON AIR ask `/api/mot/<PI>/slide/<file>?ver=<version>`: `immutable` when it is the version on disk, `no-store` otherwise; the page no longer downloads them again every 5 s nor at each visit. Off air / version unknown: timestamp address as before. `_refreshSlideList()` waits for the end of `render()` before showing the first slide: a new row was not in the page yet and thumbnails came 5 s late at each load. `gzipStatic.js` (no dependency) sends the .html / .js / .css of `web/` gzipped (page ≈ 960 → 275 kB), compressed once and kept in memory, still `no-cache` + ETag; no gzip accepted / Range / error → express.static as before. |
| **Generated logo** | A service created in the form without a logo, Picture URL nor ZMQ / EDI direct input gets a logo with its PS8 in white on a soft colour gradient with radio waves (`makeAutoLogo` / `drawAutoLogo`, app.js: drawn by the browser, no font needed on the server; 13 colours, contrast ≥ 4.5, chosen by PI modulo 13; two lines when bigger that way). It is an ordinary `slide/logo.jpg` (on air like any logo) + marker `mot/<PI>/.auto-logo.json` {ver, ps8, color} (`autoLogo.js`): generated only while `ver` = `slideVersion()` of the file, so any other write makes it a normal logo without touching the writers. Renamed service → drawn again with the same colour; first picture added in *Manage logos* (`upload-logo`) takes its place (`logo.jpg`) instead of turning with it; cleared = not made again. Button *Generate a logo* (existing services too; again = next colour; asks before replacing a real logo). `GET / POST /api/mot/:svcId/auto-logo` (409 on a real logo without `replace: true`). Existing services, imports: nothing by itself. |
| **Framing of an uploaded logo** | Uploading a logo (*Or upload a picture*, *Manage logos*) that is not 4:3 or has see-through edges opens `dlgFraming` (`chooseFraming`, app.js): *Edge colours* (file sent as before, bands made by the server; its preview = `POST /api/slides/preview`, nothing kept), *Soft background* (whole logo on the gradient of the generated logos in its main colour, `logoColors` / `frameLogo`; pale background for a dark see-through logo; card with round corners when the picture has its own background) or *Fill* (cut). The last two are drawn in the browser as 320x240 pictures. Files over ~1 MB are reduced to 800 px first (JSON limit 2 MB). `upload-logo` uses the same conversion as the main logo (black bands before 2.2). Picture URL logos: edge colours, no question (downloaded again by the server). **Framing chosen again**: a click on the logo of the form (`syncLogoFrame` / `reframeMainLogo`) or of *Manage logos* opens the same window from the original picture, sent with the upload (`source`, absent = the file itself) and kept in `mot/<PI>/source/` (`logoSource.js`: valid only while the slide has the recorded `slideVersion()`, `sources` in `GET …/auto-logo`, `GET …/logo-source/:filename`, `upload-logo` `replace: 'logo_N.jpg'`). Picture URL logo: read from its address, the URL is then cleared as after an upload. Older logos (original unknown): the slide itself without its bands (`withoutBands`, app.js: symmetric one-colour rows / columns, ≤ 40 px at the sides, ≤ 90 px top / bottom). Generated logos: not clickable. |
| **MOT logo seed** | On startup, logos are copied from `defaults/mot/` to `data/mot/` only if no `logo.jpg` exists. Uses `force: true` + try/catch. |
| **build.sh MOT copy** | Uses `find -type f` (not `cp -r`) to exclude runtime FIFOs created by odr-padenc from the .deb package. |
| **Data preservation on upgrade** | `/var/lib/dabcast/` is never modified by dpkg. demo.json only copied if absent. Logos only seeded if no logo.jpg found. |
| **Update ON AIR** | `/api/update/apply` no longer refuses ON AIR: it writes `data/runtime/resume-after-update.json`, runs `state.stopMux()`, then the installer. At start-up `takeResumeMarker()` (index.js, before the autoStart block) reads and deletes it: a marker < 30 min starts the mux like autoStart (same 2 s delay) **even when autoStart is off**; an older one (power cut…) is ignored. Mux **off** when the update starts → marker `{ keepOff: true }`: the restart that follows leaves the mux stopped even with autoStart ON (log 'it stays stopped'; a mux stopped on purpose for work came back on air after an update), autoStart applies again at the next restart; marker dropped when the update fails or nothing restarted DABcast within 60 s. Rule = `startupMuxAction()` (autoUpdate.js, tested). Install failure, or still alive 60 s after the installer → `resumeAfterUpdate()` restarts the mux on the current version. Status `stopping` shown by the update dialog. Page reload after an update (`reloadIfNewVersion`, app.js): waits while a window is open, except the Multiplex panel (`dlgMux`, a `<dialog>` shown in the page and often left open — it blocked the reload) which holds it only while one of its fields has the focus. Never test `/api/update/apply` on this PC: the sudo helper reinstalls the production package. ON AIR, `startUpdate()` first runs `dabcast-install-update --prefetch X.Y.Z` (helper v2, postinst: download + check into root-only `/var/cache/dabcast-update`) and stops the mux only for the installation; a v1 helper answers its usage (exit 2) → old sequence. Helper v2 after `dpkg -i`: the service must stay `active` 40 s in a row within 120 s, else it reinstalls the previous version (exit 5; 6 = rollback failed) — the watch runs in the helper that performs the update (the installed one). Errors carry `stage` (`download` / `install`): only `install` excludes a version from automatic updates. |
| **Docker image** | `Dockerfile` (root, `node:24-trixie-slim`, odr-dabmux / odr-padenc / odr-dabmod from trixie-backports (`-t`, nothing else taken from there), non-free `odr-audioenc` from trixie, no `PORT` variable (9090 by default, port still changeable in the settings), runs `node src/index.js` from `/opt/dabcast/server` → appDir `/opt/dabcast`, `tini` PID 1), `docker/docker-compose.yml` (host network, volume `/var/lib/dabcast`), `docker/docker-compose.prod-test.yml` (test instance: bridge network, port 9190, own data). `DABCAST_DOCKER=1` (set by the image): `/api/update/apply` and enabling automatic updates refused (400), `autoUpdateTick` does nothing, `/api/update/check` and `/api/update/auto` add `docker: true` → the update window shows `docker compose pull && docker compose up -d` instead of *Download & Install*. Release workflow: job `docker-image` builds amd64 and arm64 each on a native runner (`ubuntu-24.04-arm`, no QEMU) with a GitHub Actions layer cache (`type=gha`, one scope per arch), pushed by digest; `docker-manifest` tags `ghcr.io/<owner>/dabcast:<version>` + `latest` (multi-arch), after the .deb release. **Host updater** (optional, `docker/install-updater.sh` on the host: `/usr/local/sbin/dabcast-docker-updater` + systemd `dabcast-docker-update.path`/`.service`): `dockerUpdate.js` writes `data/.docker-update/request.json` {id, action pull\|install, X.Y.Z} and reads `status.json` (pulling → pulled \| installing → done / rolledback \| error + stage); `runHelper` goes through it in Docker (`--prefetch` = pull while ON AIR, X.Y.Z = install), so the Update button, automatic updates, health check and rollback work as with the .deb. The host pulls `<repo>:X.Y.Z`, re-tags the compose file's image name to it, `docker compose up -d`, then needs `State.Status` running 40 s within 120 s (not `Running`: true between crash-loop restarts), else re-tags the previous image id; then removes the other images of the repository (`prune`, not after a pull alone; an image used by another container is refused by `docker image rm` and kept). `agent.json` (written by the installer) = updater present → update routes send `docker: false` + `dockerUpdater: true` (page as with the .deb); absent → previous behaviour. No answer in 30 s → download error, nothing stopped. Never `/var/run/docker.sock` in the container. Tested with a local registry (pull, install, crash image rolled back, missing version, bad request); systemd units not yet run. `/api/state` adds `docker: true` → the Dablin button is hidden (no screen in the container; web player instead) and `/api/dablin/start` answers 400. Without the variable nothing changes. |
| **Release check failure** | `/api/update/check`: GitHub unreachable → additive `error` ('Cannot reach GitHub: DNS error…' / 'no answer within 8 s' / 'GitHub answered HTTP 403…'), not cached; Sys. info shows it in red instead of '✓ Up to date' (`_updateInfo.error`). Seen: the container started by Docker at boot before the Wi-Fi was up copied an empty /etc/resolv.conf → no DNS, never offered updates until recreated; `dns:` (commented in docker/docker-compose.yml, Docker page) avoids it. |
| **Automatic updates** | `autoUpdate.js` (rules, tested) + index.js: `settings.autoUpdate` (off by default; time, days, `delayDays`, `skip`), tick every 30 s (`isDue`, once a day), `loadReleaseInfo()` (cached release incl. `publishedAt`), `startUpdate(version)` (shared with the Update button, also used for the rollback: the sudo helper installs any official X.Y.Z, older ones too). Marker `data/runtime/auto-update.json` {from, to, wasOnAir, before.running} read at start-up by `autoUpdateAfterRestart()`: health check after 5 min (`healthAfterUpdate`: back on air with ≥ services RUNNING) → report, or rollback to `from` (+ `to` added to `skip`). Reports via `telegramNotifier.notifyAlways` + `settings.autoUpdateLast`. Postponed when autoStart is on but the mux is off; `_updateState.status = 'checking'` during the release check (shared lock with the Update button); settings re-read after the check; skipped while the release has no package for this arch. Test hooks only: `DABCAST_UPDATE_DRYRUN=1` (no installer), `DABCAST_AUTOUPDATE_CHECK_MS`. Routes `GET/PUT /api/update/auto`. |
| **Alerts report** | `alertReport.js` (pure, tested) + index.js. Alerts dialog, tab **Report**: `settings.alertReport` {frequency off\|daily\|weekly (Monday)\|monthly (1st), time HH:MM, lastSentAt}, off by default; tick 30 s (`reportDue`: last scheduled time not sent yet, up to 12 h late; changing the schedule sets `lastSentAt` = now, so nothing is sent at once). Plain English sentences per station (encoder stops, backup / main switches, NoData restarts, restarts by hand, metadata / cover problems, other WARN / ERROR), errors first; multiplex starts / stops, mux / outputs / watchdog messages grouped by kind, DABcast restarts, updates at the top; underruns on one line. Daily = detailed (times); week / month = one line per station (counts, days). Colour marks (no text colour in messaging apps): 📋 header, 📡 multiplex, 🔴 error, 🟠 station problem, 🟡 system warning, 🟢 nothing to report; the preview (app.js `reportPreviewHtml`) colours the lines from them and draws the dots in CSS (🟠🟡🟢 are empty squares without a colour emoji font). `splitReport()`: messages ≤ 1700 chars (Discord / ntfy / Telegram), cut on a line, a station block never split, up to 3 parts marked (1/3), the rest left to the log. Sent with `notifyAlways` (level `📋 REPORT`, scope `report`) to the Telegram / webhook channels that are on, whatever their minimum level. Source = `data/logs/events.log`: the logger (`eventsLogPath`) copies there every WARN / ERROR line and the INFO lines of `isReportEvent` (mux START / STOP SEQUENCE, WebUI on, update installed, switch to backup / back to main, manual restart) — 2 MB × 3, append-only, own rotation, first line `event journal started` (report says "events recorded only since …"). Read async once per report, never in the loops. Clear history (`DELETE /api/alerts/report/history` → `logger.clearEvents()`): events.log and its rotations removed, marker line written again; dabweb.log untouched (and the Log tab's Clear does not touch events.log). Log panel tab **Errors** reads events.log (`GET /api/logs?source=events`, same tail / since paging) instead of the last MB of dabweb.log (~30 min with many services, an error vanished from the tab); the Log panel's Clear stores its time in `data/logs/.log-cleared-at` and that tab hides older events.log lines (`eventLinesSince`), nothing deleted there; a line above the tab's text says from when its history goes (`renderLogHistory`, app.js: since the last Clear, else since the first line received). `exit: code=` INFO lines are not in events.log. Routes `GET/PUT /api/alerts/report`, `POST /api/alerts/report/send` (`preview: true` = text only; Send report now = period of the chosen frequency, daily when off). No AI, no external service. |
| **Telegram token** | Stored in `data/.telegram.json` with mode `0600`. Never expose it through `/api/telegram`, `/data`, config exports, logs, tests, or commits. |
| **Telegram failure isolation** | Network/API failures must never interrupt file logging or the ON AIR process chain. Default forwarding threshold is `ERROR`. |
| **Webhook alerts** | `webhookNotifier.js` beside Telegram (same rules: minimum level, ✅ RESOLVED options, queue + 1 s rate limit, a failure never touches logging / ON AIR). Formats: ntfy (text body, ASCII Title / Priority / Tags headers — no emoji in a header), Discord `{content}` (< 2000 chars), Slack / Mattermost / Google Chat `{text}`, Gotify `{title, message, priority}`, JSON. Config `data/.webhook.json` (0600, the address may hold a secret: never returned — `urlHint` only —, never exported, `/data` refuses dotfiles). `combineNotifiers()` puts both channels behind `logger.notifier` and the update reports (`alertNotifier`); recovery line = ✅ RESOLVED where the channel's option is on, plain INFO elsewhere. The logger gets it through `withServiceNames()` (index.js): a service scope is sent with its PS8 (`svc:22DE:meta` → `22DE RRN+:meta`, name from the current preset, as the log view of app.js), the log file keeps `svc:<id>`. Routes `GET/PUT /api/webhook`, `POST /api/webhook/test`. UI: header button **Alerts** (was Telegram, same id `btnTelegram`), dialog `dlgTelegram` with tabs Telegram / Webhook. |
| **Output disconnect alerts** | `outputMonitor.js` (zmq / edi-tcp / eti-tcp, every 5 s ON AIR): a transmitter seen since Start then gone 15 s → ERROR (alert), back → recovery line. Per output `alerts` (outputs.js DEFAULTS, absent = true = previous behaviour; edi-srt too): unchecked *Alert when the transmitter disconnects* (Multiplex panel, `🔕 no alert` in the folded summary) → the same lines as INFO, never an alert — for a receiver that disconnects on purpose (MagicDAB scanning the band, monitor stopped on purpose). SRT relay: 'transmitter disconnected' WARN → INFO, read from the saved settings at each message (changed ON AIR without restarting the relay). `alerts` is left out of `onOutputsJson` (app.js): changing it never asks for a mux restart. Order of the outputs (Multiplex panel: ⋮⋮ drag & drop, ▲ ▼ buttons, `netMove`, saved with Save) is display only (summary pills, list): each output is independent in odr-dabmux, `onOutputsJson` sorts by id so a new order never asks for a restart; the .mux takes it at the next Start. |
| **Header IP (display)** | `utils/netAddr.js` (pure, tested). `/api/state` `localIp` = the address the page was opened with, else (opened on the machine itself) the card of the default route, read again every minute — it was the first card listed, sometimes the one wired to the EasyDAB. |
| **PFT on EDI/TCP** | PFT / FEC (one setting for every EDI output) is useless over TCP. digris-edi-tcp-converter v0.12.0 logs every PFT fragment it receives over TCP as `ERROR No next AF Packet` / `ERROR PSEQ n complete` (`lib/edi/common.cpp` push_bytes: trace lines at error level, ≈ 450 lines/s measured; frames sent on are identical with or without PFT). Help line of the edi-tcp output + title of the EDI mode PFT checkbox say so. Its multihoming (several TCP connections to the same output) merges frames by TIST timestamp, not by PFT: keep timestamps on. |
| **EDI over SRT output** | NETWORK output type `edi-srt` (outputs.js: `port` = SRT listen port (UDP), `latency` ms 20-8000, `passphrase` '' or 10-79 chars `[A-Za-z0-9._~!*+=:/@-]` (goes into the srt:// address), `localPort` = internal UDP). `.mux`: EDI `protocol udp`, `destination "127.0.0.1"`, `port <localPort>`, `sourceport 0` (odr-dabmux 5.1.0 refuses a UDP destination without sourceport: 'No such node', mux stopped at Start). **PFT forced** while an SRT output is ON (an SRT live packet carries ≤ 1456 bytes, an EDI frame without PFT ~3 kB → truncated, measured); turned on by it alone → `fec 0`, else the FEC chosen for the other EDI outputs. appState `_startSrtRelays()` (after the local modulator, never fails the Start): one `/bin/sh -c 'srt-live-transmit "udp://127.0.0.1:<localPort>" "srt://:<port>?mode=listener&latency=…[&passphrase=$SRT_PASS]" 2>&1 \| sed …'` per output, key `mux:srt:<id>`, passphrase only in the environment; sed masks it in the relay's start-up line and drops its 5 s byte counts (log size; 'bytes lost' there = data read while no transmitter is connected, not SRT loss). Link losses: the relay runs with `-s:1000 -pf:json` (stats per 1000 packets, per interval), `srtLossReport()` sums `send.packetsLost` / `packetsRetransmitted` / `packetsDropped`: dropped → WARN at most every minute ('raise the latency on both ends'), lost and resent only → INFO at most every 10 min; stats lines never logged as they are. New SRT output (app.js `netAdd`): latency 2000 ms (was 1000; outputs.js fallback unchanged: old files) — seen on a Pi 5: 1200 ms lost an EDI frame every 1-3 min during another program's CPU bursts, 2000 ms none. Relay exit ON AIR → WARN, started again after `SRT_RETRY_MS` (5 s); stopped by Stop (`stopAll('mux:')`) and rollback. `srtStatus()` → `/api/mux/outputs` `srt` {running, connected, sinceMs, restarts, error, rejectMs} from the relay messages ('Accepted SRT target connection' INFO / 'SRT target disconnected' WARN; BADSECRET → WARN 'wrong passphrase' once a minute). Passphrase `(hidden)` in the diagnostic file. Tested on 9091 with a local caller: 581 EDI frames / 15 s, CRC OK, no gap; wrong passphrase refused; relay killed → back in 5 s. Checked with the MACOX DAB monitor (SRT caller, its own srt-live-transmit + dablin): ensemble and 10 services from the FIC, 1052 kbps, 10 713 AF frames, 0 CRC error, 0 AF gap; not yet with a real transmitter. `srt-tools` = `Recommends` of the .deb (updates use `dpkg -i`: never a `Depends`) and installed by install-tools.sh; missing → ERROR, the output sends nothing, the rest of the mux runs. Orphan cleanup (`_isOdrProcess`, processManager) matches `srt-live-transmit`: a relay left by a DABcast crash kept its port. Sys. info: component *SRT tools* (`srt-tools`, optional); *Mux network output* shows the output as `EDI/SRT :<port>` (the .mux only holds the local leg 127.0.0.1:localPort), estimate counted in the total only while a transmitter is connected (app.js `renderMuxNet`, `MUX_OUT` srt state). |
| **dabmux management port** | `managementport` (12720) is a **ZMQ REP** socket, not HTTP/telnet. Send `values` → per-subchannel `inputstat` (state, min/max fill, `num_underruns`, `num_overruns`, peaks). Use `odr/dabmuxStats.js` (pure-JS ZMTP client, no native zeromq dep). Telnet 12721 = parameters only, no fill stats. |
| **sub_N ↔ service mapping** | `.mux` subchannels are `sub_1…sub_N` over the services **not explicitly disabled** (`enabled !== false`) sorted by `ui.order ?? 0` — `muxBuilder` and the `/api/mux/stats` mapping must use the same filter. A missing `enabled` field counts as ON (old presets). |
| **Unique input ports** | Each service needs its own `network.ediOutputTcp.port` (two dabmux inputs on one port = "Could not bind"). `_repairDuplicatePorts()` runs at preset load and in `setPreset()` (first in mux order keeps its port, others get `_pickFreePort()`); `upsertService()` (service import) reassigns a taken port; `setService`/`addService` refuse duplicates via `_checkInputPort()`. |
| **Import / settings checks** | `validateBaseSettings()` (odr/outputs.js) checks the fields written as they are into the .mux / dabmod.ini / hackrf_transfer args (ports, `zmqEndpoint`, easyDab ip, ensemble ID / ECC / table / time offset, HACKRF mode settings) in `PATCH /api/settings` and `/api/import/full`, given fields only, every value the Settings screen sends accepted (empty port = 0): a hand-edited file is refused before anything is written. At import, `clampImportedGains()` brings SDR / HackRF gains out of range (e.g. TX gain 63 from exports made before 1.10.7) back to the limit with a WARN instead of refusing the file. SDR digital gain: 0-4 (`SDR_MAX_DIGITAL_GAIN`, outputs.js; was capped at 1 until 1.15.4): above 1 the samples are clipped (more power, spill on adjacent channels), WARN at start; gain mode (Var / Fix / Max) is chosen per SDR output. |
| **Service ON/OFF** | `enabled: false` = service left out of the `.mux` (off air, CU freed) and no encoder spawned. ON AIR, the row ON/OFF button runs Stop → PATCH → Start after confirmation; the last ON service cannot be turned OFF while ON AIR, and Start is disabled when every service is OFF. ON AIR, `addService()` and `upsertService()` (service import) create the service OFF (no restart); `deleteService()` and replacing via import only accept an OFF service whose encoder is not running. Editing an OFF service ON AIR (same condition, patch not turning it ON) saves every field — identity, bitrate, protection, port… — without restarting the mux (`setService` does not lock them, app.js asks no restart). |
| **Changes waiting for a mux restart** | ON AIR, a service edit touching `.mux` fields (PS8/16, PTY, language, bitrate, protection, PAD, slideshow, sample rate, codec, channels, ZMQ buffers, EDI transport, port, **input type** when it goes from an encoder (GStreamer / VLC / ALSA / AES67) to ZMQ / EDI direct, back, or ZMQ ↔ EDI (`input.mode`, `muxInputKind`: GStreamer ↔ VLC stays immediate) — `PENDING_MUX_FIELDS`, appState) asks *Restart now* / *Apply later* (`dlgDeferChoice`; PI change = restart now only, it renames the service). Input type applied at once used to restart / spawn odr-audioenc while the running dabmux still read the other input (EDI on its port, encoder sending ZMQ): NoData restart every 30 s for hours, red until the mux was restarted (seen 2026-12-16, Studio+); a direct input on air never restarts an encoder (`needRestart`), its new stream address is saved and used after the restart. Later = PATCH `deferMux: true` → kept in `appState._pendingMux` { id: { 'dab.bitrateKbps': 96 } } + `runtime/pending-mux.json`, **never in this.preset** (encoders restarted ON AIR — crash, switch, gain — use the preset: a new bitrate there with dabmux expecting the old one breaks the service). Checked at save as if applied (validateService, port, total CU + SPI). Applied all or nothing when the mux is off: end of Stop, Start, load (DABcast restart), an edit while off; refused → previous settings kept, WARN + `lastError`, still waiting. `getState().pendingMux` (additive) → orange banner on the Multiplex line (`muxPendingBtn`) → list (`dlgPendingMux`): Discard per service / all (`DELETE /api/mux/pending[?id=]`), *Restart the multiplex now* (Stop → Start). The form shows waiting values in orange (`withPendingMux`, `.pending-field`). Without `deferMux` (old clients) the .mux fields are ignored ON AIR as before. setPreset / delete / import of the service drop its waiting changes. **ON / OFF** waits the same way (`enabled` in `PENDING_MUX_FIELDS`): row button ON AIR → same choice; waiting = orange dashed button showing the state to come (`toggleButtonHtml`), a click cancels that change only (`DELETE /api/mux/pending?id=&field=enabled`); refused at save when every service would be OFF or the CU (waiting changes included) exceed 864; the edit form keeps editing the service as it is on air. SPI bit rate (`PUT /api/spi/settings`, also applied at the next Start) is checked against `state.plannedServices()` (services with the changes waiting); the banner turns red when the plan exceeds 864 CU (`.mux-pending.over`). **Service order** (drag & drop, ▲ ▼; keyboard arrows stay off ON AIR) waits too: `reorderServices()` ON AIR → `_deferOrder()` (on-air `ui.order` first renumbered 1…N, same relative order = same sub_N) → `ui.order` in `_pendingMux` (never from a PATCH); the table shows the order to come, `⇅ now→after` on moved rows; one 'Service order' block in the list, Discard = `DELETE ?field=ui.order` (a service's Discard keeps its place); applied with the rest, services array re-sorted. Comparisons use `PENDING_MUX_DEFAULTS` (absent `ediTransport` = udp, buffers 40/20, PAD 58…: the form always sends them). |
| **Name / PTY changed on air** | ON AIR, a PS8 / PS16 / PTY change of a service ON is sent to the running odr-dabmux through its remote control (`remotecontrol.zmqendpoint`, ZMQ REP, `tcp://lo:12722`): `set srv_N label "<PS16 or PS8>,<PS8>"` / `set srv_N pty N` (`dabmuxRcSet`, dabmuxStats.js; srv_N = muxBuilder order / filter) — `applyLiveIdentity()` (appState), called first by `PATCH /api/services/:id`. Applied → saved in the preset at once, removed from the changes waiting, log 'changed on air without restart', SPI carousel rebuilt for a name. A `set` that fails or times out (3 s; dabmux answers > 1.5 s just after a Start) is read back with `get`: the value already on air counts as applied (the preset never disagrees with the broadcast). Not applied (comma in the name — dabmux splits `label,short` on it —, refused, no remote control) → the route adds `deferMux`: it waits for the restart as before (WARN, `liveError`). PATCH answer: additive `liveApplied` / `liveError`. app.js: `f_ps8` / `f_ps16` / `f_pty` (`LIVE_MUX_FIELDS`) no longer ask Restart now / Apply later. Language, bitrate… unchanged (restart). Receivers may keep the old name in their station list until a new scan. |
| **Service linking (FM / DAB)** | `svc.linking` (optional; absent = old presets, `.mux` byte-identical): `{enabled, hard, lsn 1-4095, fm:[{pi, freqs MHz}], dab:[{sid, eid, channel}]}`, normalized by `normalizeLinking()` (validate.js: PI / SId / EId hex, FM 87.6-107.9 rounded 0.1, ≤ 8 entries, '98,5 101,2' accepted). `buildLinkingLines()` (muxBuilder, services ON only, srv_N = same order as the .mux) writes `linking` (FIG 0/6, one set per service, keyservice srv_N, `active true`, `international false`), `frequency_information` (FIG 0/21: FM per PI, DAB per EId when a channel is given, OE = other ensemble) and `other-services` (FIG 0/24: own SId lists our EId first). LSN unique among services with linking on (`_checkLinkLsn`). `linking` is in `PENDING_MUX_FIELDS`: ON AIR it waits for the restart (dabmux 4.4 / 5.1 cannot reload it). Service form tab *Linking* (app.js `fillLinking` / `readLinking` / `syncLinking`, hidden `f_linking_json` in `MUX_RESTART_FIELDS`), plain-language preview + warning for a hard link: a wrong PI / frequency sends car radios to another station. Checked with odr-dabmux 5.1.0 (config log lists the sets). |
| **Service names: no twins** | `_checkName()` (appState): a PS8 or PS16 already used by another service (case ignored, OFF services and names waiting for a restart included) is refused by addService, setService, upsertService (service import) and `applyLiveIdentity()` (before anything is sent to odr-dabmux). Checked only when the name changes: a multiplex that already has twins loads and stays editable (full import not checked). |
| **dabmux "Unstable" is sticky** | Start-up prebuffering underruns put every input in `Unstable`, and it stays so for minutes after counters stop increasing. Judge health on **counter increases**, not on the state string. The UI shows `Unstable` as `BUFFER OK` (and counts it healthy) unless underruns rose in the last 30 s (`BUF_GLITCH_WINDOW_MS`). |
| **Direct inputs DLS / DL+ (padMonitor)** | `padMonitor.js` + `GET /api/direct/meta` (read-only, display only). One TCP client of the ETI monitoring output (`easyDabOutput.netPort`, same source as the player) while ON AIR with at least one ZMQ/EDI service ON, in the player's TX modes; `sync()` every 5 s (index.js) connects / disconnects / follows the service list, reconnect at most every 10 s. Sub-channel = position in the `.mux` (same filter / order as muxBuilder). Pure JS, no audio decoding, no process: ETI frame → sub-channel → DAB+ superframe (Fire code, re-aligned frame by frame; Reed-Solomon not applied, local stream) → AU (CRC) → PAD (data_stream_element, X-PAD byte-reversed) → DL data groups (CRC) → label (charsets 0 EBU Latin / 6 UCS-2 / 15 UTF-8) + DL+ tags (character positions, length marker + 1). Slideshow: X-PAD AppTy 12/13 (start / continuation) with the DGLI (CI 1) length → MSC data groups (CRC) → MOT header mode (types 3 / 4, TransportId, segments in any order, ≤ 512 kB kept per object even before its header (more = dropped), ≤ 4 objects at once, every repetition reassembled; a TransportId reused with another first header segment restarts the object) → last JPEG / PNG kept in memory per service (identical repetitions ignored), `GET /api/direct/slide?id=`; app.js shows it as the SLS thumbnail (local slide rotation skipped for that service) and the player picks it up from there. Never throws into the socket handler; random bytes / misalignment = resync. app.js `maybeFetchDirectMeta()` (5 s) shows the text in the DLS column, DL+ badge and player; 'from encoder' until a label is decoded. Measured: 17 services ≈ 0.5 % of one Xeon core. Fixture `tests/fixtures/eti-dls-dlplus.eti.gz` = real odr-padenc 3.0 PAD multiplexed by odr-dabmux 4.4. Audio format too: `superframeFormat()` (superframe header) → additive `audio` {codec, sampleRateHz, channels} (null when nothing received for 5 s, or frames of zeros = no encoder connected); app.js `audioOf()` shows it in the table, service details and player instead of the preset's unused codec / channels / sample rate ('external' / — off air). |
| **Direct inputs without audio levels** | odr-dabmux does not measure audio: its input peaks are the levels the encoder sends (ZMQ frame header, EDI `ODRa` TAG — ODR-AudioEnc sends them). An external encoder that sends none leaves the peaks at -90 dB and dabmux reports `Silence` after 12 s. app.js (`_levelsSeen`, `inp.noLevels`): a ZMQ/EDI direct input that never reported a level above -90 dB since Start shows `BUFFER OK` (tooltip: no audio levels) instead of `SILENCE` and is not counted as an alarm; once levels were seen, `Silence` is real silence again. Display only (lost on page reload, as the other buffer tags). |
| **SPI data service** | Page "SPI" (`spi.js`, `/api/spi…` in index.js). Logos in `data/spi/logos/<sid>-<w>x<h>.png` (PNG 256 colours; source = `original/` or `slide/` logo, never `cover.jpg`). Activated (`settings.spi.enabled`) → `refreshSpiCarousel()` (index.js) builds `data/spi/spi.dat` at activation, after a logo change and **before every Start** (route + autoStart), from the services ON; `settings.spi.file` = last good carousel. `muxBuilder` adds `srv_spi` / `sub_spi` (type packet, id 63, `inputfile` + `load_entire_file true`) / `comp_spi` (type 60, `userapp "spi"`, address 1, `datagroup true`) **only when enabled AND file is set**, after the audio services (sub_1…sub_N unchanged) — without SPI the .mux is byte-identical. Data SId = `0x<ECC><EId>f1`. CU in `getState().preset.capacity` (`dataCu`, included in `totalCu`). Activation refused when the CU are missing. While ON AIR the carousel keeps the bit rate the running mux started with (`spiAirBitrate`, set by `refreshSpiCarousel('start'|'autostart'|'resume')`): a new bit rate goes on air at the next Start. |
| **SPI logos follow the slideshow** | *From slideshow* (`POST /api/spi/generate`) records in `data/spi/logo-origins.json` the source logo stamp (name, mtime, size) and the 320x240 SPI file stamp (`noteSlideshowSpiLogos`, spi.js). A 30 s timer (index.js, `unref`, stat calls only) runs `followSlideshowSpiLogos()`: source changed → SPI logos made again + carousel rebuilt (on air at the next turn, no restart); no slideshow logo left → SPI logos removed; SPI files replaced otherwise (upload, From web…, import, delete) → no longer followed. A failed conversion is not retried until the source changes again (WARN). PI rename moves the entry. |
| **SPI encoder** | `spiCarousel.js`, pure Node: binary SI (TS 102 371, ensemble names + optional multiplex logos `data/spi/logos/ensemble-<w>x<h>.png` (row MUX of the SPI page, upload only), per service DAB bearer, names, logos), MOT directory mode (EN 301 234), MSC data groups and packets (CRC-16 DAB, packet size 24/48/72/96 for 8/16/24/32 kbps). The file is read in loop by odr-dabmux: its packet count is brought to a multiple of 4 (last data group split over 1–3 more packets, `loop` option) so the continuity index does not jump before the MOT directory at each turn. MOT ContentName in EBU Latin (charset 0). Byte-identical to python-hybridspi / python-dabmot / python-dabmsc (test skipped when they are not installed); no `created` date (optional, buggy in Python). |
| **SPI programme guide (EPG)** | `spiEpg.js` (sources, cache) + `encodeProgrammeInformation` in `spiCarousel.js` (TS 102 371 binary, times in UTC, LTO flag 0; MOT type 7/1 with ScopeStart / ScopeEnd / ScopeId = service bearer). Config `data/spi/epg.json` keyed by service id (outside the preset): `grid` (weekly, local server time) / `xmltv` (url + channel) / `spixml` (url with `{date}` = YYYYMMDD). Web guides cached in `data/spi/epg/<sid>.json` (last good kept on error), fetched at start-up +30 s, every 6 h, on save and *Fetch now* (async, never in the carousel build). PI documents = today + 6 days, one per service ON and per local day (the grid is expanded from yesterday and today's document also carries a show started the evening before and still on air after midnight); carousel rebuilt at Start, on change, after a fetch and at local midnight. **odr-dabmux re-reads the file at each turn** (`load_entire_file` → `rewind()` reloads it): logos / guide changes go on air without a restart; activation / bit rate need Stop / Start. *From web…* (`importSpiLogos`): picture URL, or SI.xml matched by PI (DAB `dab:gcc.eid.sid.scids` / FM `fm:gcc.pi.freq` bearer), the station's own DAB sizes kept; unknown PI → list of stations (`choices`), never a silent pick. A PI change (PATCH route) moves the service's SPI logos, guide source / cache and web address to the new id / SId (`renameSpiService`). With no logo and no guide left, the carousel is rebuilt with the ensemble information only (`allowEmpty`, every reason but activation) so removed content leaves the air. *From web…* is a DABcast dialog: Test = `dryRun` (nothing written, preview), OK = import; last address per service id in `data/spi/web-sources.json`. **Export / import**: `exportSpiBundle` / `importSpiBundle` (spi.js) — `/api/export/full` adds `spi: { settings, logos (PNG data URLs, multiplex included), epg, webUrls }`, service files `spi` of their service (re-mapped to the new id / PI); import accepts only SPI PNG names / sizes ≤ 1 MB and http(s) addresses, never fails the rest of the import, activation refused without CU; files without `spi` change nothing. JSON body limit 2 MB, 20 MB for `/api/import/full` and `/api/import/service` only. |
| **Web player** | `/api/player/stream?id=` reads the ETI monitoring output (`easyDabOutput.netPort`, same source as Dablin) → `dablin -R <subch> -p` → `ffmpeg` MP3. Sub-channel = position in the `.mux` (same filter/order as muxBuilder). The mux socket is read **without back-pressure** (excess dropped) so a slow browser never slows dabmux. Not ODR chain processes: not in processManager/pids.json, killed when the listener disconnects, max 2 listeners. A listener = one page, not one connection (an iPhone opens two for one listen): `k` = `<page>-<listen>`, the part before the dash identifies the page (`listenerOf`), at most `MAX_CONNECTIONS` = 3 connections each; the same page asking for another station ends its previous stream; without `k`, each connection counts. ffmpeg is fed by Node (pipe): stop it with `stopFfmpeg()` (player.js, also used by loudness.js) = close its stdin, then SIGTERM, SIGKILL after 3 s — SIGTERM alone is ignored while it waits for input, and each stopped listen / cancelled measurement left an ffmpeg running. Meter: browser Web Audio analyser, or — when it stays flat while playing (iOS Safari does not route live streams through Web Audio) — `/api/player/levels?k=` peaks computed server-side on the PCM fed to ffmpeg, stamped on the stream timeline and shown at `audio.currentTime`. `ffmpeg`/`dablin` are `Recommends` (updates use `dpkg -i`, which never installs dependencies — a hard `Depends` would break updates). **Mini player** (app.js `renderMiniPlayer`, display only): ✕ / Escape stop the player, – minimises it (playing goes on). Computer: in the Services header line, always shown while ON AIR (stopped = ▶ on the last / first station, ⏮ ⏭ only choose); phones: fixed bottom bar while playing; the selected service's bar (`svcActBar`) has ▶ (ON AIR, service ON) = `plPlay` of that station in the mini player, ■ when it is the one playing (kept in step by `renderMiniPlayer` → `updateActBar`). Media Session: lock screen title / picture, play / stop, ⏮ ⏭ = previous / next station (`plStep`, multiplex order, wraps). iOS: a lock screen station change still needs Play (the prebuffer pause; an immediate `play()` was tried and reverted). Station chosen kept in localStorage `dabcast.playerStation` (`plRemember`); playing at reload (`dabcast.playerPlaying`, cleared by `plStop`) → `plAutoResume()` at the first state; sound refused by the browser (NotAllowedError, or Web Audio still suspended) → `plResumeRefused()`: toast + the first click on the page plays (not a click on the player's own buttons). Stream ended because the multiplex stopped / restarted (`muxSinceMs` changed, checked up to 6 s) → grey 'Multiplex restarted — press Play' instead of a red error. |
| **Player: network drop** | app.js `plLost()`: sound already heard, then `ended` / `error`, no data for `PL_STALL_MS` 8 s while buffering, or `currentTime` not moving for 8 s → the player stays on ('Connection lost — reconnecting…', bars down), asks `/api/player/info` every 1–5 s (up to 10 min), then opens the stream again (`plConnect()`, new key). Multiplex stopped / restarted, reason given by the server (`lastError`) or 5 tries without sound → `plFail()` = the previous messages. Sound refused by the browser at that moment → `plResumeRefused()` (first tap plays). Server levels (iOS) are held 1 s at most and dropped without sound: the bars stayed lit on the last level. |
| **Header (v1.18)** | index.html `.top .actions` = `nav.tools` (SPI/EPG … Sys. info, `button.tool` with an inline SVG icon from the sprite at the top of `<body>`: no icon font / library, works offline) + `.sys-btns` (⚙ ⏻ ? as `.ico`) + `.air` (`#btnStop` / `#btnStart` `.air-btn`, ON AIR pill and timer). Button ids unchanged (app.js locks / Start rules / handlers). Phones (≤ 820 px): `.actions` is `display: contents`, 8 equal tiles (icon above label; `#btnAuthTile` = Settings tile, clicks `#btnAuth`; Dablin hidden), ⏻ ? beside the logo, Stop · Start · ON AIR on one row. `#alertsDot` on Alerts = Telegram or webhook enabled and configured (`refreshAlertsDot`: at load and after each save). One line from 1440 px; 2 lines at 1280–1366, 3 at 821–1100 (no horizontal scroll). |
| **New interface (ui-new.js / ui-new.css)** | Loaded after app.js / style.css: the only interface (the previous layout and its `?ui=old` switch are gone). It **moves** the existing nodes of index.html (same ids, handlers, locks) into: left menu (`.nx-nav`), alarms + recent events column (`.nx-side`, events.log read every 10 s only while shown), service detail panel (`.nx-detail`). Menu windows are **pages**: `showModal` / `show` overridden on each dialog of `PAGES`, address `#key` (Back / Forward / reload), service form and bulk edit stay windows. Foot of the menu: grey *Buy me a coffee* link (`.nx-coffee`, local icon, nothing loaded from the site), hidden on phones and below 720 px of height: keep it discreet. `#supervision` (`dlgOverview`, made by ui-new.js) holds the rings (`renderRings`: capacity, CPU, memory, disk; limits of the app.js cards, whose Ensemble / Capacity / System cards are hidden there), the count cards, the transmitters (`renderTx`: outputs of `MUX_OUT`, start at boot button clicking `#muxAutoStartBtn`, network output from `/api/system/info` every 10 s only while the page is shown) and the capacity map; Services (opening page) starts with the table and keeps only the capacity (`.nx-cap`) and the changes-waiting banner. Unsaved changes = `body.nx-dirty` (typed fields, outputs / guide lines added, moved or deleted) → question before leaving, cleared by a successful save (not by Start / Stop nor auto-start); `reloadIfNewVersion` waits for it. Services table on a computer = rich rows by default (CSS grid on the same cells: picture, name + title, state, dots, meter, bit rate / CU over the codec; column widths `--row`, never content-sized after the name or the rows no longer line up; encoder error `.enc-err` on one line); *All columns* (`body.nx-all-cols`, localStorage `dabcast.nxCols`) = the plain table. Phones (≤ 820 px, `body.nx-phone`): bottom tabs, More sheet, cards, full screen service `#service=<id>`. A card shows one state only (both overlapped): the input tag (UNSTABLE…) replaces RUNNING, WARNING / ERROR hide the input tag. `window.nxAlarms()` = one list for the panel, badges and the Alarms card. System alarms are in it too (`noteSys`: CPU, memory, disk at the ring limits, capacity above 864 CU; CPU / memory only after 15 s above or below); header `.nx-sys` = the four levels from 1440 px, below only the worst alarm. app.js top-level names are used by ui-new.js: build.sh minifies both **without** `--bundle` / `--format`. Texts rewritten at each refresh go through `setText()` (app.js): writing the English again made i18n translate it again and iOS Safari scroll by itself. Checklist: `tools/ui-redesign/CHECKLIST.md`. |
| **French interface (i18n)** | `web/i18n.js` (engine, loaded first by index.html and login.html) + `web/i18n-fr.js` (dictionary, written into the page by i18n.js only in French). Display only: the English text written by index.html / app.js / login.js is the key; a MutationObserver translates text nodes and `title` / `placeholder` / `aria-label` / `data-detail` (exact text, then `{0}` patterns checked on their longest fixed part, then hand patterns, then ' · ' pieces; results memoised); `confirm` / `alert` / `prompt` wrapped. app.js never reads back displayed text, so nothing else changes; English = no dictionary loaded. Language: Settings › Language (`#s_lang`), `?lang=fr\|en`, localStorage `dabcast.lang`, else the browser's. Server error messages shown in the red banner / form messages (thrown errors, `error` answers, `lastError`, validation) are in the dictionary too: the server and the log stay in English, only the display changes (a value inside a pattern is translated again; errors joined by ' · ' or by a space after a full stop are split). **Log lines** (Log page, Recent events): written in English in the files (diagnostic, alerts and report too), translated when shown by `DABCAST_I18N.log()` with the section `log: { … }` of each language file (lines written by DABcast: WARN / ERROR and main events; values translated again; prefixes `[tag]`, `F9A3:` kept); DEBUG lines and ODR tools' output untouched, original on hover, search in both languages. **New WARN / ERROR line in the server: add it to `log` in every language** (`tests/i18nLog.test.js`: same lines and values everywhere). Never translated: user content (`SKIP` selector: `.ps`, `.dls-text`, station names, `pre` logs…), ODR tools' output (encoder last error), PTY names (official, receivers translate them), codes. **New UI text: add its French line to i18n-fr.js** (missing = shown in English, nothing breaks; `node tools/i18n/i18n.mjs status` / `todo fr` / `apply fr <tsv>` list and write them); keep French words short in the services table / header (measured at 1440 / 1366 / 1100 / 820 / 390 px). Public before login (index.js list), minified by build.sh. Cost measured: ≈ +1.5 ms of browser script a second ON AIR. **New server error message: add its French line too.** **Several languages**: `LANGS` in i18n.js = the languages of the select (en, fr, de, es, nl, it): **new UI text = a line in every `web/i18n-<code>.js`** (German: short words in the services table / phone cards, 'Gain' kept in English); one file `web/i18n-<code>.js` each = `DABCAST_I18N.start(dict, { same: [kept in English on purpose], patterns: (tr, D) => [[regexp, replacement]…] })` (hand patterns live in the language file, not in the engine); served by the route `/^\/i18n-([a-z]{2})\.js$/` (public, unknown code → next), minified by the build.sh loop over `web/i18n-*.js`. Tools (dev only, not shipped): `tools/i18n/` (`npm install` there: acorn) — `todo` (TSV of missing texts with the French hint), `apply` (TSV → language file, `{n}` checked, `--name` adds the LANGS entry), `ui-check` (headless Chromium: texts shown in English → the language's engine → leftovers TSV); procedure in tools/i18n/README.md. A help text built from several sentences goes out as one `<span>` per sentence (`netHelp`, app.js): glued into one text node, the edi-tcp help was matched by the wrong `{0}` pattern ('The émetteur, a…'). |
| **Stat cards on phones (v1.18)** | ≤ 820 px: `#statsRow` is a 4 × 2 grid (title + value; `.stat-sub` text hidden with font-size 0, its CU / CPU `.stat-bar` kept as a thin line; Capacity value `480<span class="stat-of"> / 864<span class="stat-cu"> CU</span></span>`: same text on a computer, `/864` small and CU hidden on phones). A tap on a card shows `data-detail` (title: value · sub, plain text) in `#statDetail` under the grid, 2nd tap closes; selection kept across refreshes (`_statSel`, `statDetailSync()` at the end of `renderStats`). Mux inputs keeps its action (opens Levels). Computer unchanged. |
| **Level meters (services table)** | app.js `vuMeter` writes the structure only (`td.col-level`, one `<canvas class="vu-cv">` per channel in an absolute `.vu-cvbox`: the canvas pixel size never widens the column — it grew at each Stop); levels go to `METER` (`meterTarget`) and a 10 Hz timer draws LED segments (`meterDraw`, 4 px: 3 lit + 1 gap): 3 zones as broadcast peak meters (blue, yellow for the top 2 of odr-audioenc's 6 steps, red only on clipping), instant rise / slow fall (`METER_FALL` 3 steps/s), peak segment held 1.5 s, clipping LED (last 3 px) lit 10 s after the last clip, silence = unlit segments amber after 10 s with every channel at 0 (service ON, ON AIR past the first 30 s, any encoder status; direct input only once it sent a level), tooltip at state changes only. Segments in whole screen pixels (`ledPitch` / `ledSize`, shared with the player meter): rounded one by one in CSS pixels, a zoom of 73 / 90 / 110 / 125 % gave uneven gaps and a fractional column width a blurred picture. **Never inline styles / classes per frame**: a `:has([style…])` rule of style.css made Chrome recompute the whole page's style at every change (≈ 10 % of a core). Encoder services: `GET /api/levels` (index.js, read-only, session) every 0.5 s while ON AIR and the page is visible = `rt.audioLevels` from memory, sent as 0 (`stale: true`) when not replaced for `LEVELS_STALE_MS` 1.5 s or the encoder is not running (bars froze on the last level when a stream died); `/api/state` stays at 2.5 s. ZMQ / EDI direct inputs keep the dabmux peaks of `/api/mux/stats`. Measured: server ≈ +0.5 % of a core per open page, browser in the noise. |
| **Player meter** | `plVuDraw` (app.js): LED segments in `#plVuCvL/R` (canvas, 5 px pitch), -60…0 dBFS, blue < -20, yellow to -3, red above (the Levels page's -3 dBFS margin), peak hold = one lit segment; drawn at most 30 images/s and only when a segment changes, dB figure 10 times/s. The old mask / peak divs restyled at every frame cost ≈ 6 s of main thread per 10 s (headless, no GPU) → ≈ 1.3 s. Hidden canvas (window closed / minimised, stop from the mini player) = no size: the drawing asked is kept (`PL_VU[ch].want`) and drawn by `plVuObserver` (ResizeObserver) when it shows again — the bar stayed full with the player stopped. |
| **SPI row (services table)** | `spiTableRow()` (app.js, display only): while `capacity.dataCu > 0` and no search, one grey row after the stations (`tr.spi-row`, no `data-service-id`: never dragged, selected or bulk-edited) with the data service as in the .mux: label `<ensemble shortlabel> SPI`, SId `<ECC><EId>F1`, bitrate / protection from `/api/spi` (read once per dataCu change), CU, button *SPI/EPG…* (`data-act="spi"` → `#btnSpi`). Phones: blue status dot, not dimmed, 'logos · guide' under the name. Services header on phones: Import / Export, *Bulk edit…* and + Add go on their own line under the title below 560 px (`.card-head:has(#btnBulk) > .row`, wrap allowed): with the Bulk button they overlapped the title in 1.31.0. |
| **Bulk edit window** | Button *Bulk edit…* (`#btnBulk`, between Import/Export and + Add, `dlgBulk`, app.js `bulkPlan` / `renderBulk` / `bulkApply`): client only, no new route. Ticked settings (bitrate, protection, codec, sample rate, PAD — none ticked at opening, values from the first service) applied to the ticked services through the usual `PATCH /api/services/:id` (changed paths only; HE-AAC v2 also sends `audio.channels: 2`). ZMQ / EDI direct inputs take bitrate and protection only. Preview: old → new per row, capacity after (waiting changes included, SPI CU), Apply refused above 864 CU; PAD not sent / v2 above 64 kbps / direct inputs to set in their external encoder = warnings. Services lowering their CU are sent first. ON AIR: *Apply later* = `deferMux: true` (changes waiting, banner), *Apply and restart* = confirm → Stop → PATCH each → Start (failed Start reported). |
| **Slides window** | Button Slides (app.js `renderSlides`, display only, no extra request): every slide on air with station name and DLS, from the table thumbnails (`plNowPlaying`, decoded slide for direct inputs), refreshed with `/api/state`. Wall (size S / M / L) or carousel (Manual / 5–30 s, ‹ › and arrow keys); choices in localStorage `dabcast.slides`. Full screen = `.modal-slides` (a modal `<dialog>` cannot go full screen); interval and size are buttons, not a `<select>` (its list does not open over a full screen window on Linux). Logo / cover rotation is per service on air (`_airChoice`): tiles are not in phase, on purpose (syncing them on a clock was considered and left out). |
| **Loudness (LUFS) tab** | `loudness.js` + `/api/levels/loudness` (GET state, POST `{ids, seconds}` queue, DELETE cancel). Same read-only path as the web player (ETI monitor → `dablin -R <subch> -p` → `ffmpeg -af ebur128=peak=true`), **one service at a time** (Pi CPU), results in memory only, not in processManager/pids.json. Suggested gain (`suggestLoudnessGain`, mirrored in app.js `suggestLufsGain`) = target − LUFS with the true peak kept ≤ -1 dBTP: a boost is capped (LIMITED) and a true peak already above forces a reduction (TRUE PEAK). Measurements are shifted to the current gain in the UI (`gainDb` at measure time is stored). Apply = the same PATCH `audio.gainDb` as the Peaks tab. Both tabs on phones: one card per service (`.lv-table`, 3 values in Peaks, 4 in LUFS), the CLIP / SOURCE tag beside the name (written in both cells, one shown), *Suggested gain* label (`.lv-lbl`: the column titles are hidden there). *Apply* → `applyGain()`: toast naming the station and the gain change (the player may be on another station). |
| **Stream 'Test' button** | `POST /api/streams/test` (read-only) opens the URL with `node:http`/`https` + `insecureHTTPParser`, follows up to 5 redirects, reads the ICY headers, closes. Not `fetch()`: many Shoutcast / streamABC servers answer with non-standard status lines ('ICY 200 OK', LF only) that undici rejects ('fetch failed'). 503 = server full = stream exists (same rule as `headOk`). It also reads the first ICY metadata block (`icy-metaint`) to show the `StreamTitle` (UTF-8, Latin-1 fallback); `'ICY 200 OK'` answers (refused even by insecureHTTPParser, HPE_INVALID_CONSTANT) are re-read over a raw TCP/TLS socket (`probeStreamRaw`). It also shows the audio format read from the first frames (`audioFormat.js`, pure, tested): codec, sample rate, channels — MP3 / MP2 and AAC ADTS checked on two frames in a row, Ogg Opus / Vorbis from their header; ADTS core ≤ 24 kHz = HE-AAC (rate doubled), mono core = HE-AAC v2 (PS stereo). Bytes = audio before the first ICY metadata block, or the first 8 kB / 2 s of a stream without ICY metadata (`audioPeekReader`); HLS / unknown → nothing shown. Additive `audio` field in the answer. Helps choose the service's sample rate (a 44.1 kHz MP3 ≤ 128 kbps is usually cut ≤ 17 kHz: 32 kHz loses little). |
| **Sys. info components** | `systemCheck.js` + `GET /api/system/components` (`?refresh=1` rebuilds), cached 10 min; each opening of Sys. info shows the cached list at once, then asks `?refresh=1` and redraws (app.js `loadSysComponents(el, true, true)`, '↻ checking…'): an upgrade made since shows without the ↻ button (Pi user missed it). OS = `/etc/os-release` + `dpkg --print-architecture` + kernel + `/proc/device-tree/model` (Pi). Each component (ODR-mmbTools, GStreamer plugins, VLC, dablin, ffmpeg, ImageMagick, HackRF / SoapySDR) = one `LC_ALL=C apt-cache policy` call (candidate, 30 s timeout: not root it rebuilds its cache in memory — seconds on a busy Pi, and killed it prints nothing) + `dpkg-query -W` (installed versions, fast): ok / update / missing (required) / absent (optional) / source build (`/usr/local/bin`, not checked) / present (program found, no package: never 'missing') / unknown (no package database answered); `aptOk: false` → note in the UI. Upstream newest tag of the ODR repos and dablin from GitHub (`/tags`, cached 12 h, failure = last value, informative only, never an orange status: the distribution may lag). Never starts an ODR program. Layout: update row on top, Resources card (memory, CPU, disk, mux buffers) left, System and components card right (one aligned grid), one column under 820 px. **Download diagnostic** = `GET /api/system/diagnostic` (attachment `dabcast-diagnostic-<date>.json`, read-only; `generatedAt` and file name in the server's local time with its offset + `timeZone`, log lines stay UTC): DABcast / Node version, systemReport, resources, `current.mux` + `dabmod.ini`, recent dabmux input stats, settings **without `auth`**, license key replaced by `(hidden)`, preset (stream addresses included), service runtime (status, activeUri, crashes, encLastError…), last 400 kB of dabweb.log, `advancedDiagnostics` (24 h history of Sys. info › Advanced diagnostics). Never the Telegram token (own file, not read) nor the session secret. |
| **Advanced diagnostics (Sys. info)** | `diagCollector.js` + `GET /api/diag?range=1h\|24h&svc=&since=` and `GET /api/diag/timers` (session, read-only, never acts on the broadcast). Own timers from start-up (`unref`): system every 1 s (`/proc/stat` total / busiest core / iowait, meminfo, diskstats whole disks, net/dev without lo, PSI, loadavg, thermal zones, cpu0 freq, Pi `get_throttled` every 10 s → event on change), radios every 2 s while ON AIR (dabmux `values` through the shared `fetchMuxStats()` cache of `/api/mux/stats`: min / max fill in ms = bytes × 8 / kbps, state, peaks, underrun / overrun counter rises → events; CPU of the known ODR PIDs `pm.procs`, never a /proc scan, in % of all cores). First 60 s of each input ignored (prebuffering, as `underrunReport`). RAM only: 1 h at full rate (Float64Array rings), 24 h at 30 s (min / max / avg / sum per metric), 5000 events; log lines reach it through `withServiceNames` (`_diagLogTap`: mux start / stop, encoder died, switches, WARN / ERROR). Hints (`radioHints` / `systemHints`, last hour) are worded as possibilities, never causes: regular underruns (underruns < 30 s apart = one burst; ≥ 3 bursts, gaps within 25 % — a stream gap gives several events 2 s apart), every sudden buffer drop counted (last one given), same time on other radios, buffer slowly emptying (min fill slope ≥ 5 ms/min over ≥ 10 min), CPU / disk peak within 5 s, Pi flags. Linux timers = `systemctl list-timers` LAST runs (cached 5 min). UI: Sys. info › *Advanced diagnostics…* (`dlgDiag`, app.js `_dg`): canvas charts on one time axis (buffer band + underrun red / overrun orange lines + NoData shading, CPU, pressure, disk, disk traffic, network, memory / temperature), drag = zoom, double-click = out, event click = ± 2 min; full load at opening and every 60 s, new samples only every 5 s (1 h view), stopped when closed. Measured: 0.86 % of one core (≈ 0.2 % of 4 cores), 10 radios. **Export** (button of the dialog) = the *Download diagnostic* file, which carries `advancedDiagnostics` (`exportData()`: summary per radio — underruns, gaps, min fill, NoData time, encoder stops, hints —, events with local time, every series as columns, Linux timers); no extra route. In that file the series are written one line each (`__dabcast_series_N__` placeholders in index.js): indented, one number per line, it reached 4 MB after 50 min. Summary NoData time counts only samples with `warm` = 1 (input past its first 60 s). |
| **Mux network output (Sys. info)** | `muxNetOut.js`, field `muxNet` of `/api/system/info` (read-only, only while Sys. info is open, cached 1.5 s). Outputs and bit rates read from the .mux text: `runtime/current.mux` ON AIR, `buildMuxConfig()` of the current settings off air. TCP outputs measured per connection: `ss -Htin state established ( sport = :<listening ports> )` (`bytes_acked` delta over ≥ 4 s, `RATE_WINDOW_MS`, last rate kept in between; no `-p`: scanning /proc cost ~45 ms a call, the port filter ~9 ms), loopback clients (player, padMonitor, local odr-dabmod) left out. UDP and off air: estimate (`estimateOutputKbps`, fitted on odr-dabmux and its PFT code: EDI AF = 60 + 96 + Σ(3·kbps + 8) bytes / 24 ms; PFT without FEC = 1400-byte fragments + 14 B, with FEC = RS(255,207) + 16 B headers; ETI = 2048 fixed; ZMQ ≈ Σ + 32 + 9.7 + 1.33·N). Payload only, IP headers not counted. |
| **/api/mux/stats and getState()** | Do not call `getState()` there: it consumes `lastError`, which the frontend must receive via `/api/state`. Read `state.muxRunning` / `state.preset` / `state.settings` directly. Results cached 2s, concurrent requests share one query. |

## ARCHITECTURE LOCK MODE

The project architecture is considered LOCKED.

The AI MUST ask for explicit confirmation before:

- Moving files or changing folder structure
- Splitting or merging large modules
- Introducing new frameworks or build systems
- Changing process lifecycle architecture
- Changing ON AIR state machine logic
- Altering API contracts or preset schema
- Rewriting major functions (>50 lines changed)

Default behavior:

- Assume architecture changes are NOT allowed.
- Prefer local patching over redesign.

Required question before proceeding:

"This change affects architecture or critical runtime behavior. Confirm before continuing?"

### 3.5 — NO TWO CRITICAL FILES RULE

Never modify more than ONE critical file in a single patch.

Critical files include:
- appState.js
- processManager.js
- commandBuilder.js
- muxBuilder.js

If a change requires touching multiple critical files:
- stop
- explain why
- ask for confirmation first.
