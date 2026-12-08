import test from 'node:test';
import assert from 'node:assert/strict';
import { WebhookLogNotifier, buildWebhookRequest, combineNotifiers } from '../src/webhookNotifier.js';

const entry = { hostname: 'pi', timestamp: '2026-12-08T10:00:00.000Z', level: 'ERROR', scope: 'svc:F9A3', message: 'encoder died' };

function recorder(status = 200) {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, ...opts }); return { ok: status < 300, status, text: async () => 'bad token' }; };
  return { calls, fetchImpl };
}

test('ntfy: text body, ASCII title, priority and tags by level', () => {
  const r = buildWebhookRequest('ntfy', 'https://ntfy.sh/x', entry);
  assert.equal(r.body, '[svc:F9A3] encoder died');
  assert.equal(r.headers.Priority, '5');
  assert.equal(r.headers.Tags, 'rotating_light');
  assert.match(r.headers.Title, /^DABcast @ pi - ERROR$/);
  const ok = buildWebhookRequest('ntfy', 'https://ntfy.sh/x', { ...entry, level: '✅ RESOLVED' });
  assert.equal(ok.headers.Title, 'DABcast @ pi - RESOLVED');   // no emoji in an HTTP header
  assert.equal(ok.headers.Tags, 'white_check_mark');
  assert.equal(buildWebhookRequest('ntfy', 'u', { ...entry, level: 'WARN' }).headers.Priority, '4');
});

test('discord / slack / gotify / json bodies', () => {
  assert.match(JSON.parse(buildWebhookRequest('discord', 'u', entry).body).content, /ERROR \[svc:F9A3\][\s\S]*encoder died/);
  assert.match(JSON.parse(buildWebhookRequest('slack', 'u', entry).body).text, /encoder died/);
  const g = JSON.parse(buildWebhookRequest('gotify', 'u', entry).body);
  assert.equal(g.priority, 8);
  assert.equal(g.message, '[svc:F9A3] encoder died');
  const j = JSON.parse(buildWebhookRequest('json', 'u', entry).body);
  assert.deepEqual([j.host, j.level, j.scope, j.message], ['pi', 'ERROR', 'svc:F9A3', 'encoder died']);
  assert.ok(JSON.parse(buildWebhookRequest('discord', 'u', { ...entry, message: 'x'.repeat(5000) }).body).content.length < 2000);
});

test('minimum level, recovery option, sends to the address', async () => {
  const { calls, fetchImpl } = recorder();
  const n = new WebhookLogNotifier({ url: 'https://ntfy.sh/t', format: 'ntfy', minLevel: 'WARN', fetchImpl, minIntervalMs: 0, recovery: { services: true } });
  assert.equal(n.notify({ level: 'INFO', message: 'quiet' }), false);
  assert.equal(n.notify({ level: 'ERROR', message: 'loud' }), true);
  assert.equal(n.notifyRecovery('outputs', { message: 'x' }), false);
  assert.equal(n.notifyRecovery('services', { message: 'back' }), true);
  await n.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://ntfy.sh/t');
  assert.equal(calls[0].body, '[app] loud');
});

test('a failing address never throws into DABcast; sendTest reports it', async () => {
  const { fetchImpl } = recorder(401);
  const errors = [];
  const n = new WebhookLogNotifier({ url: 'https://x.test/h', format: 'json', fetchImpl, minIntervalMs: 0, onError: (m) => errors.push(m) });
  n.notify({ level: 'ERROR', message: 'boom' });
  await n.flush();
  assert.match(errors[0], /HTTP 401: bad token/);
  await assert.rejects(() => n.sendTest(), /HTTP 401/);
  assert.throws(() => new WebhookLogNotifier({ url: 'ftp://x' }), /http/);
});

test('combineNotifiers: every channel, recovery line plain where its option is off', () => {
  const log = [];
  const mk = (name, rec) => ({
    notify: (e) => { log.push(`${name}:${e.level}`); return true; },
    notifyAlways: (e) => { log.push(`${name}:always`); },
    notifyRecovery: (k) => { if (!rec) return false; log.push(`${name}:resolved`); return true; },
  });
  assert.equal(combineNotifiers(null, null), null);
  const single = mk('a', true);
  assert.equal(combineNotifiers(single, null), single);
  const c = combineNotifiers(mk('tg', true), mk('wh', false));
  c.notify({ level: 'ERROR' });
  c.notifyAlways({});
  assert.equal(c.notifyRecovery('services', { message: 'back' }), true);
  assert.deepEqual(log, ['tg:ERROR', 'wh:ERROR', 'tg:always', 'wh:always', 'tg:resolved', 'wh:INFO']);
  const broken = { notify: () => { throw new Error('x'); }, notifyAlways() {}, notifyRecovery: () => false };
  assert.doesNotThrow(() => combineNotifiers(broken, mk('ok', false)).notify({ level: 'ERROR' }));
});
