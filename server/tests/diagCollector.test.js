import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Ring, Downsampler, parseProcStat, parseMeminfo, parseDiskstats, parseNetDev, parsePressure, parsePidStat,
  throttleText, fillMs, classifyLogEvent, radioHints, systemHints, parseTimers, createDiagCollector,
} from '../src/diagCollector.js';

test('Ring keeps the last N samples in order, NaN as null', () => {
  const r = new Ring(['a'], 3);
  for (let i = 1; i <= 5; i++) r.push(i * 1000, { a: i === 4 ? undefined : i });
  assert.deepEqual(r.slice(), { t: [3000, 4000, 5000], a: [3, null, 5] });
  assert.deepEqual(r.slice(4000).t, [4000, 5000]);
  assert.equal(r.firstTime(), 3000);
});

test('Downsampler folds 30 s buckets with each aggregation', () => {
  const ring = new Ring(['avg', 'max', 'min', 'sum'], 10);
  const d = new Downsampler({ avg: 'avg', max: 'max', min: 'min', sum: 'sum' }, ring, 30000);
  d.add(0, { avg: 2, max: 1, min: 5, sum: 1 });
  d.add(10000, { avg: 4, max: 9, min: 3, sum: 2 });
  d.add(30000, { avg: 1, max: 1, min: 1, sum: 1 });   // next bucket: the first one is pushed
  assert.deepEqual(ring.slice(), { t: [15000], avg: [3], max: [9], min: [3], sum: [3] });
});

test('/proc and /sys parsers', () => {
  const cpus = parseProcStat('cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 50 0 50 350 50 0 0 0 0 0\nintr 1 2\n');
  assert.equal(cpus.length, 2);
  assert.deepEqual(cpus[0], { name: 'cpu', total: 1000, idle: 800, iowait: 100 });
  assert.deepEqual(parseMeminfo('MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 2048 kB\nSwapFree: 1024 kB\n'), { memPct: 75, swapMb: 1 });
  const ds = '   8       0 sda 10 0 100 5 20 0 200 7 0 30 12 0 0 0 0\n   8       1 sda1 10 0 100 5 20 0 200 7 0 30 12 0 0 0 0\n 179 0 mmcblk0 1 0 8 1 2 0 16 1 0 50 2\n   7 0 loop0 1 0 8 1 2 0 16 1 0 50 2\n';
  assert.deepEqual(parseDiskstats(ds), { rdSectors: 108, wrSectors: 216, busyMs: 50 });   // partitions and loop ignored
  const nd = 'Inter-| Receive\n face |bytes\n    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n  eth0: 1000 10 1 2 0 0 0 0 2000 20 3 4 0 0 0 0\n';
  assert.deepEqual(parseNetDev(nd), { rx: 1000, tx: 2000, err: 10 });
  assert.equal(parsePressure('some avg10=0.00 avg60=0.00 avg300=0.00 total=123456\nfull avg10=0 total=9\n'), 123456);
  assert.equal(parsePidStat('1234 (odr audio enc) S 1 2 3 4 5 6 7 8 9 10 250 50 0 0 20 0'), 300);
  assert.equal(throttleText(0x5), 'under-voltage, throttled');
  assert.equal(fillMs(8640, 48), 1440);
  assert.equal(fillMs(-1, 48), null);
  assert.equal(fillMs(18446744073709551615, 88), null);   // odr-dabmux 'no measure yet' (SIZE_MAX) while NoData
  assert.equal(fillMs(20064, 88), 1824);
});

test('log lines → events (underruns come from the counters, not from the log)', () => {
  assert.equal(classifyLogEvent({ level: 'INFO', scope: 'mux', message: '--- START SEQUENCE ---' }).kind, 'mux');
  assert.deepEqual(classifyLogEvent({ level: 'ERROR', scope: 'svc:521A', message: 'encoder died — crash #1/1' }), { kind: 'crash', svc: '521A', text: 'encoder died — crash #1/1' });
  assert.equal(classifyLogEvent({ level: 'INFO', scope: 'svc:521A', message: 'failover: 1 crashes — switching main => backup' }).kind, 'stream');
  assert.equal(classifyLogEvent({ level: 'WARN', scope: 'svc:521A', message: 'odr-dabmux input underruns: +3 in 5 min' }), null);
  assert.equal(classifyLogEvent({ level: 'WARN', scope: 'svc:22DE:meta', message: '[err] empty response from URL' }), null);
  assert.equal(classifyLogEvent({ level: 'ERROR', scope: 'svc:8090:audioenc', message: 'exit: code=5 signal=null' }), null);
  assert.equal(classifyLogEvent({ level: 'DEBUG', scope: 'mux:odr-dabmux', message: '[stderr] WARN inputZMQ sub_10 input empty' }), null);
  assert.equal(classifyLogEvent({ level: 'ERROR', scope: 'mux', message: 'HackRF not detected' }).kind, 'error');
  assert.equal(classifyLogEvent({ level: 'INFO', scope: 'webui', message: 'listening' }), null);
});

const series = (n, stepMs, f) => {
  const s = { t: [], minFillMs: [], maxFillMs: [], state: [] };
  for (let i = 0; i < n; i++) { s.t.push(i * stepMs); s.minFillMs.push(f(i)); s.maxFillMs.push(f(i) + 300); s.state.push(0); }
  return s;
};

test('radio hints: periodic, alone / simultaneous, slow drain, never a cause', () => {
  const steady = series(400, 2000, () => 1400);
  assert.deepEqual(radioHints(steady, [], { svcId: 'A' }), [{ level: 'ok', text: 'No underrun in this period.' }]);
  const periodic = [0, 1, 2, 3, 4].map((i) => ({ t: 100000 + i * 180000, kind: 'underrun', svc: 'A', n: 1 }));
  const h = radioHints(steady, periodic, { svcId: 'A', others: periodic });
  assert.ok(h.some((x) => /regular intervals \(5 bursts, about every 3 min\).*possible periodic cause/.test(x.text)));
  // bursts of several events 2-4 s apart, every ~15-17 min (FunAntho, HLS): one burst each, still regular
  const bursty = [0, 904, 1853, 2868].flatMap((m) => [0, 4, 6].map((s) => ({ t: m * 1000 + s * 1000, kind: 'underrun', svc: 'A', n: 50 })));
  assert.ok(radioHints(steady, bursty, { svcId: 'A' }).some((x) => /4 bursts, about every 16 min/.test(x.text)));
  // 2 bursts only, or irregular ones: no periodic hint
  assert.ok(!radioHints(steady, bursty.slice(0, 6), { svcId: 'A' }).some((x) => /regular/.test(x.text)));
  const irregular = [0, 120, 1500, 1700].map((m) => ({ t: m * 1000, kind: 'underrun', svc: 'A', n: 1 }));
  assert.ok(!radioHints(steady, irregular, { svcId: 'A' }).some((x) => /regular/.test(x.text)));
  assert.ok(h.some((x) => /mostly on this radio alone/.test(x.text)));
  const others = periodic.map((e) => ({ ...e, svc: 'B', t: e.t + 3000 }));
  assert.ok(radioHints(steady, periodic, { svcId: 'A', others: [...periodic, ...others] }).some((x) => /same time on other radios/.test(x.text)));
  const drain = series(600, 2000, (i) => 1400 - i * 0.5);   // −15 ms per minute over 20 min
  assert.ok(radioHints(drain, [], { svcId: 'A' }).some((x) => /slowly empties \(about 15 ms per minute\).*possible clock drift/.test(x.text)));
  for (const x of h) assert.doesNotMatch(x.text, /\bis caused\b|\bbecause\b/);
});

test('radio hints: every sudden buffer drop counted, the last one given', () => {
  const t = [0, 2000, 4000, 6000, 8000, 10000], minFillMs = [1500, 1500, 0, 0, 1400, 100], state = t.map(() => 0);
  const h = radioHints({ t, minFillMs, state }, [], { svcId: 'A' });
  assert.ok(h.some((x) => new RegExp(`2 sudden buffer drops \\(last at ${new Date(10000).toLocaleTimeString().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`).test(x.text)));
  assert.ok(radioHints({ t: t.slice(0, 4), minFillMs: minFillMs.slice(0, 4), state }, [], { svcId: 'A' }).some((x) => /^Sudden buffer drop at /.test(x.text)));
});

test('system hints: CPU / disk peaks within 5 s of an underrun', () => {
  const sys = { t: [0, 1000, 2000], cpuMax: [20, 95, 20], cpuCoreMax: [30, 99, 30], diskBusyPct: [0, 0, 0], iowait: [0, 0, 0] };
  const h = systemHints(sys, [{ t: 4000, kind: 'underrun', svc: 'A' }]);
  assert.match(h[0].text, /1 underrun\(s\) within 5 s of a CPU peak: possible processing delay/);
  assert.match(systemHints({ ...sys, cpuMax: [1, 1, 1], cpuCoreMax: [1, 1, 1] }, [{ t: 0, kind: 'underrun' }])[0].text, /does not look involved/);
});

test('parseTimers keeps the last runs of the last 24 h', () => {
  const now = Date.parse('2026-12-12T17:16:00');
  const txt = 'Sat 2026-12-12 17:33:32 CET 17min left    Sat 2026-12-12 16:31:02 CET 45min ago    anacron.timer                anacron.service\n'
    + 'Sat 2026-12-12 18:22:02 CET 1h 5min left  Wed 2026-12-09 09:06:08 CET 3 days ago   apt-daily.timer              apt-daily.service\n'
    + 'Sun 2026-12-13 00:00:00 CET 6h left       -                           -            dpkg-db-backup.timer         dpkg-db-backup.service\n';
  assert.deepEqual(parseTimers(txt, now), [{ t: Date.parse('2026-12-12T16:31:02'), unit: 'anacron' }]);
});

test('collector: counter rises become underrun events, fill in ms, a counter going back is ignored', async () => {
  let t = 1_000_000;
  let inputs = { A: { minFill: 8640, maxFill: 10368, underruns: 240, overruns: 0, state: 'Unstable', peakLeft: -12, peakRight: -14 } };
  const c = createDiagCollector({
    getMux: async () => ({ running: true, inputs }), getServices: () => [{ id: 'A', name: 'RADIO A', kbps: 48 }], getPids: () => [], now: () => t,
  });
  await c._sample.radios();                                   // first reading: no event (start-up counters)
  for (let i = 0; i < 29; i++) {                              // first 58 s: start-up prebuffering, ignored
    t += 2000; inputs = { A: { ...inputs.A, underruns: 240 + 2 * i } };
    await c._sample.radios();
  }
  t += 2000; inputs = { A: { ...inputs.A, underruns: 299 } };   // 60 s: counted
  await c._sample.radios();
  t += 2000; inputs = { A: { ...inputs.A, underruns: 5 } };   // dabmux restarted
  await c._sample.radios();
  const snap = c.snapshot({ svc: 'A' });
  assert.deepEqual(snap.events.map((e) => [e.kind, e.n]), [['underrun', 3]]);
  assert.equal(snap.radio.minFillMs.length, 32);
  assert.equal(snap.radio.minFillMs[0], 1440);
  assert.deepEqual(snap.radio.underruns.slice(-3), [0, 3, 0]);
  assert.equal(snap.radio.underruns.slice(0, -3).reduce((a, b) => a + b, 0), 0);
  assert.deepEqual(snap.radios, [{ id: 'A', name: 'RADIO A' }]);
  assert.ok(Array.isArray(snap.hints));
  c.onLog({ timestamp: new Date(t).toISOString(), level: 'ERROR', scope: 'svc:A', message: 'encoder died — crash #1/1' });
  assert.equal(c.snapshot({ since: t - 1 }).events.at(-1).kind, 'crash');
  // export: summary per radio + columns, local times from the given formatter
  const x = c.exportData({ iso: (ms) => `T${ms}`, timers: [{ t, unit: 'anacron' }] });
  const ra = x.radios[0];
  assert.equal(ra.id, 'A'); assert.equal(ra.kbps, 48);
  assert.equal(ra.summary.underruns, 3); assert.equal(ra.summary.underrunEvents, 1); assert.equal(ra.summary.encoderStops, 1);
  assert.equal(ra.summary.minFillMsLastHour.min, 1440);
  assert.equal(ra.lastHour.t.length, 32);
  assert.ok(x.events.every((e) => e.time === `T${e.t}`));
  assert.deepEqual(x.linuxTimers, [{ time: `T${t}`, t, unit: 'anacron' }]);
  assert.ok(Array.isArray(x.system.lastHour.t) && /not proven causes/.test(x.about));
});

test('collector: NoData time of the summary leaves the start-up prebuffering out', async () => {
  let t = 1_000_000;
  let inputs = { A: { minFill: 0, maxFill: 0, underruns: 0, overruns: 0, state: 'NoData', peakLeft: -90, peakRight: -90 } };
  const c = createDiagCollector({ getMux: async () => ({ running: true, inputs }), getServices: () => [{ id: 'A', name: 'A', kbps: 48 }], getPids: () => [], now: () => t });
  for (let i = 0; i < 30; i++) { await c._sample.radios(); t += 2000; }   // 0 … 58 s NoData: prebuffering
  inputs = { A: { ...inputs.A, state: 'Streaming' } };
  for (let i = 0; i < 5; i++) { await c._sample.radios(); t += 2000; }
  inputs = { A: { ...inputs.A, state: 'NoData' } };                       // real gap: 2 samples = 4 s
  for (let i = 0; i < 2; i++) { await c._sample.radios(); t += 2000; }
  assert.equal(c.exportData().radios[0].summary.noDataSecLastHour, 4);
});

test('collector: a system sample on this machine never throws', async () => {
  const c = createDiagCollector({ getMux: async () => null, getServices: () => [], getPids: () => [{ key: 'self', pid: process.pid }] });
  await c._sample.system(); await c._sample.radios();
  await new Promise((r) => setTimeout(r, 1100));
  await c._sample.system(); await c._sample.radios();
  const s = c.snapshot();
  assert.equal(s.sys.t.length, 2);
  assert.ok(s.sys.cpu[1] === null || (s.sys.cpu[1] >= 0 && s.sys.cpu[1] <= 100));
});
