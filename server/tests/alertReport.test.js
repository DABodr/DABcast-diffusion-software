import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeReportSettings, isReportEvent, lastScheduledAt, periodStart, reportDue,
  parseEventLine, readEvents, buildReport, splitReport, REPORT_MAX_CHARS, REPORT_MAX_PARTS, EVENTS_STARTED_MSG, eventLinesSince
} from '../src/alertReport.js';
import { FileLogger } from '../src/logger.js';

const at = (s) => new Date(s);   // local time
const line = (d, level, scope, msg) => `[${d.toISOString()}] [${level}] [${scope}] ${msg}`;
const ev = (d, level, scope, msg) => parseEventLine(line(d, level, scope, msg));

test('settings: defaults and validation', () => {
  assert.deepEqual(normalizeReportSettings(undefined), { frequency: 'off', time: '08:00', lastSentAt: null });
  assert.deepEqual(normalizeReportSettings({ frequency: 'weekly', time: '7:00', lastSentAt: 'x' }), { frequency: 'weekly', time: '08:00', lastSentAt: null });
  assert.equal(normalizeReportSettings({ frequency: 'hourly' }).frequency, 'off');
});

test('events kept: WARN / ERROR, and only the INFO lines a report needs', () => {
  assert.equal(isReportEvent('WARN', 'svc:22DE:meta', '[err] empty response from URL'), true);
  assert.equal(isReportEvent('ERROR', 'mux', 'odr-dabmod crashed (code=1)'), true);
  assert.equal(isReportEvent('INFO', 'mux', '--- START SEQUENCE ---'), true);
  assert.equal(isReportEvent('INFO', 'svc:22DE', 'manual restart on the main stream (https://x)'), true);
  assert.equal(isReportEvent('INFO', 'svc:22DE', 'failover: 1 crashes — switching main => backup (https://b)'), true);
  assert.equal(isReportEvent('INFO', 'probe', 'svc:22DE: audio detected on https://m — switching back to main'), true);
  assert.equal(isReportEvent('INFO', 'svc:22DE:meta', '[json] artist=OK title=OK cover=yes'), false);
  assert.equal(isReportEvent('DEBUG', 'svc:22DE:audioenc', '[stderr] In: [====|====]'), false);
  assert.equal(isReportEvent('INFO', 'svc:22DE', '[failover] switch: https://a => https://b'), false);
});

test('schedule: daily / weekly (Monday) / monthly (1st), 12 h grace, sent once', () => {
  const now = at('2026-12-09T14:00:00');   // a Wednesday
  assert.deepEqual(lastScheduledAt({ frequency: 'daily', time: '08:00' }, now), at('2026-12-09T08:00:00'));
  assert.deepEqual(lastScheduledAt({ frequency: 'daily', time: '20:00' }, now), at('2026-12-08T20:00:00'));
  assert.deepEqual(lastScheduledAt({ frequency: 'weekly', time: '08:00' }, now), at('2026-12-07T08:00:00'));
  assert.deepEqual(lastScheduledAt({ frequency: 'monthly', time: '08:00' }, now), at('2026-12-01T08:00:00'));
  assert.deepEqual(periodStart('weekly', at('2026-12-07T08:00:00')), at('2026-11-30T08:00:00'));
  assert.deepEqual(periodStart('monthly', at('2026-12-01T08:00:00')), at('2026-11-01T08:00:00'));
  assert.deepEqual(reportDue({ frequency: 'daily', time: '08:00', lastSentAt: null }, now), at('2026-12-09T08:00:00'));
  assert.equal(reportDue({ frequency: 'daily', time: '08:00', lastSentAt: at('2026-12-09T08:00:10').toISOString() }, now), null);
  assert.equal(reportDue({ frequency: 'daily', time: '08:00', lastSentAt: null }, at('2026-12-09T21:00:00')), null);   // > 12 h late
  assert.equal(reportDue({ frequency: 'off', time: '08:00', lastSentAt: null }, now), null);
});

test('report: per station, in plain words, with the times', () => {
  const from = at('2026-12-08T08:00:00'), to = at('2026-12-09T08:00:00');
  const events = [
    ev(at('2026-12-09T03:12:00'), 'ERROR', 'svc:22DE', 'encoder died — crash #1/1, ran 300s, uri=https://m'),
    ev(at('2026-12-09T03:12:01'), 'INFO', 'svc:22DE', 'failover: 1 crashes — switching main => backup (https://b) [headOk=false]'),
    ev(at('2026-12-09T03:12:02'), 'ERROR', 'svc:22DE:audioenc', 'exit: code=1 signal=null'),
    ev(at('2026-12-09T03:40:00'), 'ERROR', 'svc:22DE', 'encoder died — crash #1/1, ran 20s, uri=https://b'),
    ev(at('2026-12-09T06:30:00'), 'INFO', 'probe', 'svc:22DE: audio detected on https://m — switching back to main'),
    ev(at('2026-12-08T12:05:00'), 'WARN', 'svc:8020:meta', '[repeated 8x] [err] empty response from URL'),
    ev(at('2026-12-08T13:10:00'), 'WARN', 'svc:8020:meta', '[err] empty response from URL'),
    ev(at('2026-12-08T09:00:00'), 'INFO', 'mux', '--- START SEQUENCE ---'),
    ev(at('2026-12-08T10:00:00'), 'ERROR', 'mux', 'odr-dabmod crashed (code=1)'),
    ev(at('2026-12-08T10:30:00'), 'ERROR', 'mux', 'odr-dabmod crashed (code=1)'),
  ];
  const services = [{ id: '22DE', name: 'RRN+' }, { id: '8020', name: 'Jazz' }, { id: 'F444', name: 'Flamenco' }];
  const text = buildReport({ events, services, from, to, frequency: 'daily' });
  assert.match(text, /^📋 Daily report — Tue Dec 8 08:00 to Wed Dec 9 08:00/);
  assert.match(text, /🔴 RRN\+ \(22DE\)\n {2}– encoder stopped 2×: 03:12, 03:40\n {2}– switched to the backup stream 1×: 03:12\n {2}– back on the main stream 1×: 06:30/);
  assert.match(text, /🟠 Jazz \(8020\)\n {2}– metadata: "empty response from URL" 10×, mostly 12:00 \(9\), 13:00 \(1\)/);
  assert.match(text, /🟢 1 other service: nothing to report/);
  assert.match(text, /📡 Multiplex: started 1× \(09:00\)/);
  assert.match(text, /🔴 mux: "odr-dabmod crashed \(code=N\)" 2× \(first 10:00, last 10:30\)/);
  assert.doesNotMatch(text, /exit: code/);
});

test('report: quiet period, journal too recent, length limit', () => {
  const from = at('2026-12-08T08:00:00'), to = at('2026-12-09T08:00:00');
  const quiet = buildReport({ events: [], coverFrom: at('2026-12-09T07:00:00'), services: [{ id: 'A1B2', name: 'X' }], from, to });
  assert.match(quiet, /events recorded only since Dec 9 07:00/);
  assert.match(quiet, /🟢 All services \(1\): nothing to report/);
  assert.match(quiet, /🟢 Nothing to report: no warning or error in the period\./);
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `S${String(i).padStart(3, '0')}`, name: `Station ${i}` }));
  const events = many.map((s, i) => ev(at(`2026-12-08T${String(9 + (i % 10)).padStart(2, '0')}:00:00`), 'ERROR', `svc:${s.id}`, 'encoder died — crash #1/1, ran 3s, uri=https://x'));
  const long = buildReport({ events, services: many, from, to });
  assert.ok(long.length <= REPORT_MAX_CHARS * REPORT_MAX_PARTS, long.length);
  assert.match(long, /… \(\d+ more lines, see the log\)$/);
  const parts = splitReport(long);
  assert.equal(parts.length, REPORT_MAX_PARTS);
  for (const p of parts) assert.ok(p.length <= REPORT_MAX_CHARS, p.length);
  assert.match(parts[0], /^📋 Daily report — .* \(1\/3\)\n/);
  assert.match(parts[1], /^\(2\/3\) 📋 Daily report — /);
  assert.equal(parts.join('\n').split('\n').filter((l) => /^ {2}– encoder stopped/.test(l)).length,
    long.split('\n').filter((l) => /^ {2}– encoder stopped/.test(l)).length);   // nothing lost between the parts
});

test('splitReport: a station block is never cut between two messages', () => {
  const block = (i) => [`⚠ Station ${i} (S${i})`, '  – encoder stopped 2×: 03:12, 03:40', '  – switched to the backup stream 1×: 03:12', '  – back on the main stream 1×: 06:30'];
  const text = ['Daily report — x', '', ...Array.from({ length: 40 }, (_, i) => block(i)).flat()].join('\n');
  const parts = splitReport(text, 600);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    const ls = p.split('\n').slice(1);   // after the header line
    assert.ok(!ls[0].startsWith('  '), `part starts inside a block: ${ls[0]}`);
    assert.ok(!/^⚠/.test(ls[ls.length - 1]), 'part ends with a station name alone');
    assert.ok(p.length <= 600, p.length);
  }
});

test('splitReport: a short report is one message, unchanged', () => {
  assert.deepEqual(splitReport('Daily report — x\n\nMultiplex: no start or stop'), ['Daily report — x\n\nMultiplex: no start or stop']);
});

test('week / month: one line per station, counts and days', () => {
  const from = at('2026-11-01T08:00:00'), to = at('2026-12-01T08:00:00');
  const events = [
    ev(at('2026-11-08T09:44:00'), 'ERROR', 'svc:521A', 'encoder died — crash #1/1, ran 3s, uri=https://m'),
    ev(at('2026-11-08T10:43:00'), 'INFO', 'svc:521A', 'failover: 1 crashes — switching main => backup (https://b) [headOk=true]'),
    ev(at('2026-11-09T14:54:00'), 'ERROR', 'svc:521A', 'encoder died — crash #1/1, ran 3s, uri=https://b'),
    ev(at('2026-11-20T12:00:00'), 'WARN', 'svc:8020:meta', '[repeated 4x] [err] empty response from URL'),
  ];
  const text = buildReport({ events, services: [{ id: '521A', name: 'Studio+' }, { id: '8020', name: 'Jazz' }], from, to, frequency: 'monthly' });
  assert.match(text, /^📋 Monthly report — November 2026/);
  assert.match(text, /^🔴 Studio\+ \(521A\): 2 encoder stops \(Nov 8 → Nov 9\), 1 switch to backup$/m);
  assert.match(text, /^🟠 Jazz \(8020\): metadata "empty response from URL" 5×$/m);
  assert.doesNotMatch(text, /^ {2}– /m);
});

test('logger copies the report events to events.log (marker first), readEvents reads them back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-report-'));
  try {
    const events = path.join(dir, 'events.log');
    const log = new FileLogger(path.join(dir, 'dabweb.log'), { eventsLogPath: events });
    log.line('svc:22DE:audioenc', '[stderr] In: [===|===]', 'DEBUG');
    log.line('svc:22DE:meta', '[json] artist=OK title=OK cover=yes');
    log.line('svc:22DE', 'encoder died — crash #1/1, ran 3s, uri=https://x', 'ERROR');
    log.line('mux', '--- START SEQUENCE ---');
    const lines = fs.readFileSync(events, 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], new RegExp(`\\[INFO\\] \\[report\\] ${EVENTS_STARTED_MSG}$`));
    assert.match(lines[1], /\[ERROR\] \[svc:22DE\] encoder died/);
    const r = await readEvents(events, new Date(Date.now() - 86400000), new Date(Date.now() + 1000));
    assert.equal(r.events.length, 3);
    assert.ok(r.coverFrom instanceof Date);   // journal started inside the period
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('clearEvents: report history emptied, marker written again, dabweb.log untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dabcast-report-'));
  try {
    const events = path.join(dir, 'events.log');
    const main = path.join(dir, 'dabweb.log');
    const log = new FileLogger(main, { eventsLogPath: events });
    log.line('svc:22DE', 'encoder died — crash #1/1, ran 3s, uri=https://x', 'ERROR');
    fs.writeFileSync(`${events}.1`, line(new Date(), 'ERROR', 'mux', 'old rotated event') + '\n');
    const before = fs.readFileSync(main, 'utf8');
    assert.equal(log.clearEvents(), true);
    assert.equal(fs.existsSync(`${events}.1`), false);
    const lines = fs.readFileSync(events, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`\\[report\\] ${EVENTS_STARTED_MSG}$`));
    assert.equal(fs.readFileSync(main, 'utf8'), before);
    log.line('mux', 'odr-dabmod crashed (code=1)', 'ERROR');   // recording goes on
    assert.equal(fs.readFileSync(events, 'utf8').trim().split('\n').length, 2);
    assert.equal(new FileLogger(path.join(dir, 'other.log')).clearEvents(), false);   // no journal
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('eventLinesSince: Log panel Clear hides older events.log lines, keeps the rest', () => {
  const text = [
    '[2026-12-18T05:00:00.000Z] [ERROR] [svc:F124] encoder died',
    '[2026-12-18T06:00:00.000Z] [WARN] [svc:F124:meta] [err] empty response from URL',
    'line without a time',
    '',
  ].join('\n');
  assert.equal(eventLinesSince(text, 0), text);   // never cleared: unchanged
  const out = eventLinesSince(text, Date.parse('2026-12-18T05:30:00.000Z'));
  assert.equal(out, text.split('\n').slice(1).join('\n'));
  assert.ok(out.endsWith('\n'));   // last line still complete
});
