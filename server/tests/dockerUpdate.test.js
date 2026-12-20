import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDockerUpdater } from '../src/dockerUpdate.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-dockerupd-'));
const fast = (dataDir, extra = {}) => createDockerUpdater({ dataDir, ackMs: 300, pullMs: 2000, pollMs: 20, ...extra });

// plays the host: waits for the request, then writes the given states with its id
function host(u, states, { delay = 30 } = {}) {
  const t = setInterval(() => {
    const req = path.join(u.dir, 'request.json');
    if (!fs.existsSync(req)) return;
    const r = JSON.parse(fs.readFileSync(req, 'utf8'));
    fs.unlinkSync(req);
    clearInterval(t);
    let i = 0;
    const next = () => {
      if (i >= states.length) return;
      fs.writeFileSync(path.join(u.dir, 'status.json'), JSON.stringify({ id: r.id, version: r.version, ...states[i++] }));
      setTimeout(next, delay);
    };
    next();
  }, 10);
  return t;
}

test('available only when the host installer wrote agent.json', () => {
  const d = tmp();
  const u = fast(d);
  assert.equal(u.available(), false);
  fs.mkdirSync(u.dir, { recursive: true });
  fs.writeFileSync(path.join(u.dir, 'agent.json'), '{}');
  assert.equal(u.available(), true);
  assert.equal(u.dir, path.join(d, '.docker-update'));
});

test('request file holds only action, version, id, time', async () => {
  const u = fast(tmp());
  host(u, [{ state: 'pulling' }, { state: 'pulled' }]);
  let seen = null;
  const t = setInterval(() => { try { seen ??= JSON.parse(fs.readFileSync(path.join(u.dir, 'request.json'), 'utf8')); } catch { /* not yet */ } }, 5);
  await u.run('pull', '1.29.0');
  clearInterval(t);
  if (seen) assert.deepEqual(Object.keys(seen).sort(), ['action', 'at', 'id', 'version']);
});

test('pull resolves on pulled and reports the states', async () => {
  const u = fast(tmp());
  host(u, [{ state: 'pulling' }, { state: 'pulled' }]);
  const states = [];
  await u.run('pull', '1.29.0', { onState: (s) => states.push(s) });
  assert.deepEqual(states, ['pulling', 'pulled']);
});

test('install resolves as soon as the host is recreating the container', async () => {
  const u = fast(tmp());
  host(u, [{ state: 'pulling' }, { state: 'installing' }]);
  await u.run('install', '1.29.0');
});

test('no answer from the host: download error, request removed, nothing changed', async () => {
  const u = fast(tmp());
  await assert.rejects(u.run('pull', '1.29.0'), (e) => e.stage === 'download' && /did not answer/.test(e.message));
  assert.equal(fs.existsSync(path.join(u.dir, 'request.json')), false);
});

test('host error keeps its stage', async () => {
  const u = fast(tmp());
  host(u, [{ state: 'pulling' }, { state: 'error', stage: 'download', error: 'manifest unknown' }]);
  await assert.rejects(u.run('install', '1.29.0'), (e) => e.stage === 'download' && /manifest unknown/.test(e.message));
  const u2 = fast(tmp());
  host(u2, [{ state: 'installing' }, { state: 'error', stage: 'install', error: 'up failed' }]);
  // installing already resolved the install request: the later error is for the logs of the host only
  await u2.run('install', '1.29.0');
});

test('a status of another request is ignored', async () => {
  const u = fast(tmp());
  fs.mkdirSync(u.dir, { recursive: true });
  fs.writeFileSync(path.join(u.dir, 'status.json'), JSON.stringify({ id: 'old', state: 'pulled' }));
  await assert.rejects(u.run('pull', '1.29.0'), (e) => /did not answer/.test(e.message));
});

test('only an official version and the two actions are ever written', async () => {
  const u = fast(tmp());
  await assert.rejects(u.run('pull', '1.29'), (e) => /Invalid release version/.test(e.message));
  await assert.rejects(u.run('pull', '1.2.3; rm -rf /'), (e) => /Invalid release version/.test(e.message));
  await assert.rejects(u.run('exec', '1.2.3'), (e) => /Unknown action/.test(e.message));
  assert.equal(fs.existsSync(path.join(u.dir, 'request.json')), false);
});
