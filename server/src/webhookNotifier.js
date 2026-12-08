// Log alerts sent to a web address (webhook): ntfy (push on phones, no account), Discord, Slack /
// Mattermost / Google Chat, Gotify, or plain JSON (Home Assistant, n8n, Node-RED…). Same interface and
// rules as TelegramLogNotifier: minimum level, "✅ RESOLVED" messages, queue + rate limit, and a failure
// never affects file logging or the ON AIR chain. The address may hold a secret (Discord / Gotify token,
// ntfy topic): stored in data/.webhook.json (0600), never returned by the API nor exported.
import os from 'node:os';

const LEVEL_PRIORITY = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };
export const WEBHOOK_FORMATS = ['ntfy', 'discord', 'slack', 'gotify', 'json'];
const MAX_TEXT = 1900;   // Discord: 2000 characters per message

function normalizeLevel(level) {
  const normalized = String(level || 'ERROR').toUpperCase();
  return Object.hasOwn(LEVEL_PRIORITY, normalized) ? normalized : 'ERROR';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// HTTP request for one alert, by format. Exported for the tests.
export function buildWebhookRequest(format, url, { hostname, timestamp, level, scope, message }) {
  const title = `DABcast @ ${hostname} — ${level}`;
  const text = String(message).slice(0, MAX_TEXT);
  const full = `${title} [${scope}]\n${timestamp}\n${text}`;
  const isError = level === 'ERROR';
  const isWarn = level === 'WARN';
  const isResolved = String(level).includes('RESOLVED') || String(level).includes('UPDATE');
  const json = (body) => ({ url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  switch (format) {
    case 'ntfy':
      // plain text body; title / priority / tags in headers (ASCII only: the level emoji goes in the tags)
      return {
        url,
        method: 'POST',
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          Title: `DABcast @ ${hostname} - ${String(level).replace(/[^\x20-\x7e]/g, '').trim()}`.replace(/[^\x20-\x7e]/g, ''),
          Priority: isError ? '5' : isWarn ? '4' : '3',
          Tags: isError ? 'rotating_light' : isWarn ? 'warning' : isResolved ? 'white_check_mark' : 'radio',
        },
        body: `[${scope}] ${text}`,
      };
    case 'discord': return json({ content: full });
    case 'slack': return json({ text: full });   // Slack, Mattermost, Google Chat, Rocket.Chat
    case 'gotify': return json({ title, message: `[${scope}] ${text}`, priority: isError ? 8 : isWarn ? 5 : 2 });
    default: return json({ source: 'DABcast', host: hostname, timestamp, level, scope, message: text, text: full });
  }
}

export class WebhookLogNotifier {
  constructor({
    url,
    format = 'ntfy',
    minLevel = 'ERROR',
    hostname = os.hostname(),
    fetchImpl = globalThis.fetch,
    minIntervalMs = 1000,
    maxQueueSize = 100,
    requestTimeoutMs = 10000,
    recovery = {},
    onError = (message) => console.error(message),
  } = {}) {
    if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('Webhook address (http:// or https://) is required');
    this.url = String(url);
    this.format = WEBHOOK_FORMATS.includes(format) ? format : 'json';
    this.minLevel = normalizeLevel(minLevel);
    this.hostname = hostname;
    this.fetchImpl = fetchImpl;
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.maxQueueSize = Math.max(1, Number(maxQueueSize) || 100);
    this.requestTimeoutMs = Math.max(1, Number(requestTimeoutMs) || 10000);
    this.recovery = { outputs: recovery?.outputs === true, services: recovery?.services === true };
    this.onError = onError;
    this._queue = [];
    this._draining = null;
    this._lastSendMs = 0;
  }

  accepts(level) {
    return LEVEL_PRIORITY[normalizeLevel(level)] >= LEVEL_PRIORITY[this.minLevel];
  }

  notify({ timestamp = new Date().toISOString(), level = 'INFO', scope = 'app', message = '' } = {}) {
    const normalizedLevel = normalizeLevel(level);
    if (!this.accepts(normalizedLevel)) return false;
    this._enqueue({ timestamp, level: normalizedLevel, scope, message });
    return true;
  }

  notifyAlways({ timestamp = new Date().toISOString(), level = 'INFO', scope = 'app', message = '' } = {}) {
    this._enqueue({ timestamp, level, scope, message });
    return true;
  }

  notifyRecovery(kind, { timestamp = new Date().toISOString(), scope = 'app', message = '' } = {}) {
    if (!this.recovery[kind]) return false;
    this._enqueue({ timestamp, level: '✅ RESOLVED', scope, message });
    return true;
  }

  async sendTest() {
    await this._send({ timestamp: new Date().toISOString(), level: 'INFO', scope: 'webhook', message: 'Webhook notifications are working.' });
  }

  async flush() {
    while (this._draining || this._queue.length > 0) {
      if (!this._draining) this._startDrain();
      await this._draining;
    }
  }

  _enqueue(entry) {
    if (this._queue.length >= this.maxQueueSize) this._queue.shift();
    this._queue.push(entry);
    this._startDrain();
  }

  _startDrain() {
    if (this._draining) return;
    this._draining = this._drain().finally(() => {
      this._draining = null;
      if (this._queue.length > 0) this._startDrain();
    });
  }

  async _drain() {
    while (this._queue.length > 0) {
      const remainingDelay = this.minIntervalMs - (Date.now() - this._lastSendMs);
      if (remainingDelay > 0) await sleep(remainingDelay);
      const entry = this._queue.shift();
      try {
        await this._send(entry);
      } catch (err) {
        try { this.onError(`Webhook notification failed: ${err?.message || err}`); } catch { /* never affects DABcast */ }
      }
      this._lastSendMs = Date.now();
    }
  }

  async _send(entry) {
    const req = buildWebhookRequest(this.format, this.url, { hostname: this.hostname, ...entry });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body, signal: controller.signal });
      if (!response.ok) {
        let detail = '';
        try { detail = (await response.text()).slice(0, 200).trim(); } catch { /* optional */ }
        throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw new Error(`no answer within ${Math.round(this.requestTimeoutMs / 1000)} s`);
      // fetch only says 'fetch failed': name the cause (unknown host, refused, certificate…)
      const code = err?.cause?.code || err?.cause?.message;
      if (code) { let host = ''; try { host = new URL(this.url).host; } catch { /* kept empty */ } throw new Error(`cannot reach ${host || 'the address'} (${code})`); }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
}

// Several alert channels (Telegram + webhook) behind the single notifier the logger knows.
// Recovery lines: each channel sends its "✅ RESOLVED" message, or the plain INFO line when its option is off.
export function combineNotifiers(...list) {
  const all = list.filter(Boolean);
  if (all.length === 0) return null;
  if (all.length === 1) return all[0];
  return {
    notify(entry) { let any = false; for (const n of all) { try { any = n.notify(entry) || any; } catch { /* isolated */ } } return any; },
    notifyAlways(entry) { for (const n of all) { try { n.notifyAlways(entry); } catch { /* isolated */ } } return true; },
    notifyRecovery(kind, entry) {
      for (const n of all) {
        try { if (!n.notifyRecovery?.(kind, entry)) n.notify({ ...entry, level: 'INFO' }); } catch { /* isolated */ }
      }
      return true;
    },
  };
}
