import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './fsutil.js';
import { isReportEvent, EVENTS_MAX_SIZE, EVENTS_MAX_FILES, EVENTS_STARTED_MSG } from './alertReport.js';

const DEFAULT_MAX_SIZE = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_FILES = 5;
const DEDUP_WINDOW_MS = 5000;
const DEDUP_MAX_ENTRIES = 200;
// ERROR dedup for loop-based scopes (metadata loop, probe) — 5-minute window
const DEDUP_ERROR_WINDOW_MS = 300000;
const DEDUP_ERROR_SCOPES = new Set(['sls', 'img', 'dls', 'probe']);

export class FileLogger {
  constructor(logFilePath, { maxSize = DEFAULT_MAX_SIZE, maxFiles = DEFAULT_MAX_FILES, notifier = null, eventsLogPath = null } = {}) {
    this.logFilePath = logFilePath;
    this.maxSize = maxSize;
    this.maxFiles = maxFiles;
    this.notifier = notifier;
    this._currentSize = 0;
    this._checkInterval = 100; // check size every N writes
    this._writeCount = 0;
    this._dedup = new Map(); // anti-spam: key → { count, lastWriteMs }
    ensureDir(path.dirname(logFilePath));

    // Read current file size on startup
    try {
      this._currentSize = fs.statSync(logFilePath).size;
    } catch {
      this._currentSize = 0;
    }

    // events.log: WARN / ERROR and a few INFO lines (isReportEvent) for the Alerts report, kept for months
    // (2 MB × 3, append-only, own rotation) while this log keeps hours of DEBUG
    this._events = null;
    if (eventsLogPath) {
      try {
        const fresh = !fs.existsSync(eventsLogPath);
        this._events = new FileLogger(eventsLogPath, { maxSize: EVENTS_MAX_SIZE, maxFiles: EVENTS_MAX_FILES });
        if (fresh) this._events._write(`[${new Date().toISOString()}] [INFO] [report] ${EVENTS_STARTED_MSG}\n`);
      } catch { this._events = null; }
    }
  }

  line(scope, msg, level = 'INFO') {
    const lvl = String(level).toUpperCase();

    // Anti-spam dedup for DEBUG and WARN (5s window)
    // and for ERROR in loop-based scopes (5-minute window)
    const isLoopError = lvl === 'ERROR' && (DEDUP_ERROR_SCOPES.has(scope) || String(scope).endsWith(':meta'));
    if (lvl === 'DEBUG' || lvl === 'WARN' || isLoopError) {
      const window = isLoopError ? DEDUP_ERROR_WINDOW_MS : DEDUP_WINDOW_MS;
      const dedupKey = `${scope}|${this._msgSignature(msg)}`;
      const now = Date.now();
      const entry = this._dedup.get(dedupKey);

      if (entry && (now - entry.lastWriteMs) < window) {
        entry.count++;
        return;
      }

      // Window expired or first occurrence
      let prefix = '';
      if (entry && entry.count > 0) {
        prefix = `[repeated ${entry.count}x] `;
      }

      this._dedup.set(dedupKey, { count: 0, lastWriteMs: now });
      if (this._dedup.size > DEDUP_MAX_ENTRIES) this._cleanupDedup(now);

      this._emit(scope, `${prefix}${msg}`, lvl);
      return;
    }

    this._emit(scope, msg, lvl);
  }

  _emit(scope, msg, level, recoveryKind = null) {
    const timestamp = new Date().toISOString();
    const logLine = `[${timestamp}] [${level}] [${scope}] ${msg}\n`;
    this._write(logLine);
    if (this._events && isReportEvent(level, scope, msg)) {
      try { this._events._write(logLine); } catch { /* the report journal never affects logging */ }
    }
    if (!this.notifier) return;

    try {
      // recovery line: "✅ RESOLVED" message when its Telegram option is on, else an ordinary line
      if (recoveryKind && this.notifier.notifyRecovery?.(recoveryKind, { timestamp, scope, message: String(msg) })) return;
      const result = this.notifier.notify({ timestamp, level, scope, message: String(msg) });
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* remote notifications must never affect file logging */ }
  }

  // Clear report history (Alerts → Report): events.log and its rotations removed, the journal restarts
  // with its marker line (the report then says "events recorded only since …"). dabweb.log untouched.
  clearEvents() {
    const ev = this._events;
    if (!ev) return false;
    for (let i = ev.maxFiles; i >= 1; i--) { try { fs.unlinkSync(`${ev.logFilePath}.${i}`); } catch { /* none */ } }
    try { fs.unlinkSync(ev.logFilePath); } catch { /* none */ }
    ev._currentSize = 0;
    ev._writeCount = 0;
    ev._write(`[${new Date().toISOString()}] [INFO] [report] ${EVENTS_STARTED_MSG}\n`);
    return true;
  }

  // INFO line telling that an incident is over (kind: 'outputs' | 'services', see TelegramLogNotifier.recovery)
  recovery(kind, scope, msg) {
    this._emit(scope, msg, 'INFO', kind);
  }

  _write(logLine) {
    fs.appendFileSync(this.logFilePath, logLine, 'utf8');
    this._currentSize += Buffer.byteLength(logLine, 'utf8');
    this._writeCount++;

    // Check rotation periodically (not on every write for performance)
    if (this._writeCount >= this._checkInterval) {
      this._writeCount = 0;
      if (this._currentSize >= this.maxSize) {
        this._rotate();
      }
    }
  }

  _msgSignature(msg) {
    if (/^(\[stderr\] )?In: \[/.test(msg)) return 'VU_METER';
    if (msg.includes('skipping slide insertion')) return 'PADENC_SKIP_SLIDE';
    return msg.slice(0, 60);
  }

  _cleanupDedup(now) {
    for (const [key, entry] of this._dedup) {
      const scope = key.split('|')[0];
      const maxAge = DEDUP_ERROR_SCOPES.has(scope) ? DEDUP_ERROR_WINDOW_MS * 2 : DEDUP_WINDOW_MS * 2;
      if (now - entry.lastWriteMs > maxAge) {
        this._dedup.delete(key);
      }
    }
  }

  _rotate() {
    try {
      // Delete oldest archive if at limit
      const oldest = `${this.logFilePath}.${this.maxFiles}`;
      try { fs.unlinkSync(oldest); } catch { /* ok */ }

      // Shift existing archives: .4 -> .5, .3 -> .4, etc.
      for (let i = this.maxFiles - 1; i >= 1; i--) {
        const from = `${this.logFilePath}.${i}`;
        const to = `${this.logFilePath}.${i + 1}`;
        try { fs.renameSync(from, to); } catch { /* ok */ }
      }

      // Current log -> .1
      fs.renameSync(this.logFilePath, `${this.logFilePath}.1`);
      this._currentSize = 0;
    } catch {
      // If rotation fails, continue logging to current file
    }
  }
}
