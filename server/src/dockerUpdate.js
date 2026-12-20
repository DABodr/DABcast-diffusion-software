// Updates of the Docker image, asked by DABcast and done by the host.
//
// A container cannot replace itself (pull + recreate are actions of the host's Docker engine), and giving it
// /var/run/docker.sock would make the web page root on the host. Instead DABcast writes a request file in its
// data volume and a small host script (docker/dabcast-docker-updater, started by a systemd path unit, installed
// by docker/install-updater.sh) does the work and answers in a status file:
//
//   <data>/.docker-update/agent.json    written by the host installer: the updater is there
//   <data>/.docker-update/request.json  { id, action: 'pull' | 'install', version: 'X.Y.Z', at }   (DABcast)
//   <data>/.docker-update/status.json   { id, state, stage?, error?, version, at }                 (host)
//
// The host only accepts an official X.Y.Z and the two actions: nothing else from the container is executed.
// States: pulling → pulled (pull) | pulling → installing → done | rolledback (install) | error (stage download | install).
// Dot directory: the /data route of the page never serves it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function createDockerUpdater({ dataDir, ackMs = 30000, pullMs = 20 * 60000, pollMs = 1000 }) {
  const dir = path.join(dataDir, '.docker-update');
  const file = (n) => path.join(dir, n);
  const readStatus = () => { try { return JSON.parse(fs.readFileSync(file('status.json'), 'utf8')); } catch { return null; } };

  // The host updater is installed (its installer wrote agent.json). A stale file (updater removed by hand) only
  // costs a clear error after ackMs, before anything is stopped.
  function available() {
    try { return fs.statSync(file('agent.json')).isFile(); } catch { return false; }
  }

  // Asks the host for `action` and resolves when it is done: 'pull' → image downloaded; 'install' → the host
  // is recreating the container (this process is about to be stopped). Rejects with err.stage = download | install.
  function run(action, version, { onState } = {}) {
    return new Promise((resolve, reject) => {
      const fail = (stage, msg) => { const e = new Error(msg); e.stage = stage; reject(e); };
      if (action !== 'pull' && action !== 'install') return fail('download', `Unknown action: ${action}`);
      if (!VERSION_RE.test(String(version || ''))) return fail('download', `Invalid release version: ${version}`);
      const id = crypto.randomUUID();
      try {
        fs.mkdirSync(dir, { recursive: true });
        const tmp = file(`request.json.${process.pid}.tmp`);
        fs.writeFileSync(tmp, JSON.stringify({ id, action, version, at: new Date().toISOString() }) + '\n');
        fs.renameSync(tmp, file('request.json'));
      } catch (e) { return fail('download', `Update request not written: ${e.message}`); }
      const start = Date.now();
      let last = null;
      const timer = setInterval(() => {
        const s = readStatus();
        const mine = s && s.id === id ? s : null;
        if (mine && mine.state !== last) { last = mine.state; onState?.(mine.state); }
        if (!mine) {
          if (Date.now() - start > ackMs) {
            clearInterval(timer);
            try { fs.unlinkSync(file('request.json')); } catch { /* taken meanwhile */ }
            fail('download', 'The host updater did not answer (docker/install-updater.sh not installed, or its systemd unit stopped): nothing was changed');
          }
          return;
        }
        if (mine.state === 'error') { clearInterval(timer); return fail(mine.stage === 'install' ? 'install' : 'download', String(mine.error || 'host updater failed')); }
        if (action === 'pull' && mine.state === 'pulled') { clearInterval(timer); return resolve({}); }
        if (action === 'install' && ['installing', 'done', 'rolledback'].includes(mine.state)) {
          clearInterval(timer);
          if (mine.state === 'rolledback') return fail('install', String(mine.error || 'new version did not stay up, previous version back'));
          return resolve({});
        }
        if (Date.now() - start > pullMs) { clearInterval(timer); fail('download', 'The host updater did not finish in time'); }
      }, pollMs);
    });
  }

  return { available, run, dir };
}
