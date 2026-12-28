// Frozen odr-dabmux: the process runs (and its management port still answers) but no frame leaves it any more, so
// every service is off air and nothing else notices (seen: EDI input with a prebuffer bigger than its buffer).
// Sign used: the ETI monitoring output (same as the web player), which sends a frame every 24 ms while the mux works.
// Alert only: never stops nor restarts anything. index.js calls tick() every MUX_ALIVE_CHECK_MS ON AIR.
import net from 'node:net';

export const MUX_ALIVE_CHECK_MS = 10000;
export const MUX_FROZEN_MS = 30000;

// true = data received, false = connected but nothing sent, null = no connection (cannot tell)
export function probeEti(port, { host = '127.0.0.1', timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    let connected = false;
    const sock = net.connect({ host, port });
    const end = (v) => { clearTimeout(t); sock.destroy(); resolve(v); };
    const t = setTimeout(() => end(connected ? false : null), timeoutMs);
    sock.on('connect', () => { connected = true; });
    sock.once('data', () => end(true));
    sock.on('error', () => end(null));
    sock.on('close', () => end(null));
  });
}

export class MuxAlive {
  constructor({ logger, probe = probeEti, now = () => Date.now() }) {
    Object.assign(this, { logger, probe, now });
    this.runKey = null;
    this.silentSince = 0;    // first check of this run without any frame
    this.alertedAt = 0;      // kept over a Stop / Start: the recovery line comes with the first frame after it
    this.frozen = false;     // shown by the page
  }

  async tick({ running, runKey, port }) {
    if (!running) { this.runKey = null; this.silentSince = 0; this.frozen = false; return; }
    if (runKey !== this.runKey) { this.runKey = runKey; this.silentSince = 0; this.frozen = false; }
    const at = this.now();
    const ok = await this.probe(port);
    if (this.runKey !== runKey) return;
    if (ok === null) { if (!this.frozen) this.silentSince = 0; return; }
    if (ok) {
      this.silentSince = 0;
      this.frozen = false;
      if (this.alertedAt) {
        const msg = `odr-dabmux sends frames again (${Math.round((this.now() - this.alertedAt) / 1000)} s after the alert)`;
        this.alertedAt = 0;
        if (typeof this.logger.recovery === 'function') this.logger.recovery('outputs', 'mux', msg); else this.logger.line('mux', msg);
      }
      return;
    }
    if (!this.silentSince) this.silentSince = at;
    if (this.frozen || at - this.silentSince < MUX_FROZEN_MS) return;
    this.frozen = true;
    this.alertedAt = this.now();
    this.logger.line('mux', `odr-dabmux is frozen: it runs but has sent no frame for ${Math.round((at - this.silentSince) / 1000)} s — every service is off air, restart the multiplex (Stop, then Start)`, 'ERROR');
  }
}
