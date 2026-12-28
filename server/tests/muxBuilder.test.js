import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildMuxConfig } from '../src/odr/muxBuilder.js';

const makeConfig = (txMode = 'EASYDAB') => ({
  settings: {
    ensemble: { idHex: '0xF408', eccHex: '0xE1', label: 'TestEnsemble', shortlabel: 'TEST', internationalTable: 1, localTimeOffset: 'auto' },
    dabmux: { telnetPort: 12721, managementPort: 12720, zmqEndpoint: 'tcp://lo:12722', txMode, easyDabOutput: { ip: '0.0.0.0', port: 18081, netPort: 9901 }, ediTcpListenPort: 13000, ediPftEnabled: false, ediFec: 2, ediTistOffsetSec: 0 }
  },
  preset: {
    services: [{
      identity: { ps8: 'RADIO1', ps16: 'RadioOne', serviceIdHex: '0xF408', pi: 'F408', pty: 10, languageHex: '0x0F' },
      dab: { bitrateKbps: 88, protectionLevel: 3 },
      input: { zmqBuffer: 40, zmqPrebuffering: 20 },
      network: { ediOutputTcp: { port: 9001 } },
      pad: { sls: { enabled: true } }
    }]
  }
});

describe('buildMuxConfig', () => {
  it('contains reconfig-counter hash in ensemble', () => {
    const mux = buildMuxConfig(makeConfig());
    assert.ok(mux.includes('reconfig-counter hash'));
  });

  it('contains shortlabel in services section', () => {
    const mux = buildMuxConfig(makeConfig());
    assert.ok(mux.includes('shortlabel "RADIO1"'));
  });

  it('contains label in services section', () => {
    const mux = buildMuxConfig(makeConfig());
    assert.ok(mux.includes('label "RadioOne"'));
  });

  it('EASYDAB mode: outputs contain zmq', () => {
    const mux = buildMuxConfig(makeConfig('EASYDAB'));
    assert.ok(mux.includes('zmq "zmq+tcp://'));
    assert.ok(mux.includes('throttle "simul://"'));
  });

  it('EDI mode: outputs contain edi block', () => {
    const mux = buildMuxConfig(makeConfig('EDI'));
    assert.ok(mux.includes('edi {'));
    assert.ok(mux.includes('protocol tcp'));
    assert.ok(mux.includes('listenport 13000'));
    assert.ok(mux.includes('dablin "tcp://0.0.0.0:9901"'));
    assert.ok(!mux.includes('enable_pft'));
  });

  it('EDI mode: GatesAir compatibility enables PFT with configurable FEC', () => {
    const cfg = makeConfig('EDI');
    cfg.settings.dabmux.ediTcpListenPort = 14000;
    cfg.settings.dabmux.ediPftEnabled = true;
    cfg.settings.dabmux.ediFec = 2;
    cfg.settings.dabmux.ediTistOffsetSec = 5;
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('listenport 14000'));
    assert.ok(mux.includes('enable_pft true'));
    assert.ok(mux.includes('fec 2'));
    assert.ok(mux.includes('tist_offset 5'));
  });

  it('USRP1 mode: outputs contain stdout fifo', () => {
    const mux = buildMuxConfig(makeConfig('USRP1'));
    assert.ok(mux.includes('stdout "fifo:///dev/stdout?type=raw"'));
  });

  it('HACKRF mode: outputs contain EDI (not ZMQ)', () => {
    const cfg = makeConfig('HACKRF');
    cfg.settings.dabmux.ediPftEnabled = true;
    cfg.settings.dabmux.ediTistOffsetSec = 5;
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('throttle "simul://"'));
    assert.ok(mux.includes('protocol tcp'));
    assert.ok(mux.includes('listenport'));
    assert.ok(mux.includes('dablin "tcp://0.0.0.0:9901"'));
    assert.ok(!mux.includes('zmq "zmq+tcp://'));
    assert.ok(!mux.includes('enable_pft'));
    assert.ok(!mux.includes('tist_offset'));
  });

  it('subchannel uses zmq-buffer 40 from service', () => {
    const mux = buildMuxConfig(makeConfig());
    assert.ok(mux.includes('zmq-buffer 40'));
  });

  it('contains user-applications slideshow when SLS enabled', () => {
    const mux = buildMuxConfig(makeConfig());
    assert.ok(mux.includes('userapp "slideshow"'));
  });

  it('EEP-B service includes protection-profile EEP_B', () => {
    const cfg = makeConfig();
    cfg.preset.services[0].dab.eepMode = 'B';
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('protection-profile EEP_B'));
  });

  it('EEP-A service does NOT include protection-profile', () => {
    const mux = buildMuxConfig(makeConfig());
    assert.ok(!mux.includes('protection-profile'));
  });

  it('ZMQ direct mode: inputproto zmq, tcp://0.0.0.0', () => {
    const cfg = makeConfig();
    cfg.preset.services[0].input.mode = 'ZMQ';
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('inputproto zmq'));
    assert.ok(mux.includes('inputuri "tcp://0.0.0.0:9001"'));
    assert.ok(mux.includes('zmq-buffer 40'));
    assert.ok(mux.includes('zmq-prebuffering 20'));
    assert.ok(!mux.includes('127.0.0.1'));
  });

  it('EDI direct mode: never a prebuffer bigger than the buffer (odr-dabmux loops for ever)', () => {
    const lines = (zmqBuffer, zmqPrebuffering) => {
      const cfg = makeConfig();
      Object.assign(cfg.preset.services[0].input, { mode: 'EDI', zmqBuffer, zmqPrebuffering });
      return buildMuxConfig(cfg).match(/^ +(?:buffer|prebuffering) \d+$/gm).slice(0, 2).map((l) => Number(l.trim().split(' ')[1]));
    };
    assert.deepEqual(lines(20, 40), [80, 40]);
    assert.deepEqual(lines(undefined, 60), [120, 60]);
    assert.deepEqual(lines(40, 40), [40, 40]);
    assert.deepEqual(lines(80, 40), [80, 40]);
  });

  it('EDI direct mode: inputproto edi, udp://, buffer-management', () => {
    const cfg = makeConfig();
    cfg.preset.services[0].input.mode = 'EDI';
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('inputproto edi'));
    assert.ok(mux.includes('inputuri "udp://:9001"'));
    assert.ok(mux.includes('buffer-management prebuffering'));
    assert.ok(mux.includes('buffer 40'));
    assert.ok(mux.includes('prebuffering 20'));
    assert.ok(!mux.includes('zmq-prebuffering'));
  });

  it('EDI direct mode over TCP: odr-dabmux listens on tcp://0.0.0.0:port, same buffers', () => {
    const cfg = makeConfig();
    cfg.preset.services[0].input.mode = 'EDI';
    const udp = buildMuxConfig(cfg);
    cfg.preset.services[0].input.ediTransport = 'udp';
    assert.equal(buildMuxConfig(cfg), udp);   // explicit 'udp' = old presets, byte-identical
    cfg.preset.services[0].input.ediTransport = 'tcp';
    const tcp = buildMuxConfig(cfg);
    assert.ok(tcp.includes('inputproto edi'));
    assert.ok(tcp.includes('inputuri "tcp://0.0.0.0:9001"'));
    assert.ok(!tcp.includes('udp://'));
    assert.equal(tcp.replace('inputuri "tcp://0.0.0.0:9001"', 'inputuri "udp://:9001"'), udp);
  });

  it('default (no mode): inputproto "zmq", tcp://127.0.0.1', () => {
    const cfg = makeConfig();
    // No input.mode set — defaults to local audioenc
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('inputproto "zmq"'));
    assert.ok(mux.includes('inputuri "tcp://127.0.0.1:9001"'));
  });

  it('GSTREAMER mode falls back to local audioenc ZMQ', () => {
    const cfg = makeConfig();
    cfg.preset.services[0].input = { ...cfg.preset.services[0].input, mode: 'GSTREAMER' };
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('inputuri "tcp://127.0.0.1:9001"'));
  });
  it("leaves explicitly disabled services out of the mux and renumbers sub_N", () => {
    const cfg = makeConfig();
    const base = cfg.preset.services[0];
    cfg.preset.services = [
      { ...base, enabled: false, ui: { order: 0 }, identity: { ...base.identity, ps8: "OFFSTA", serviceIdHex: "0xF401" }, network: { ediOutputTcp: { port: 9001 } } },
      { ...base, enabled: true, ui: { order: 1 }, identity: { ...base.identity, ps8: "ONSTA", serviceIdHex: "0xF402" }, network: { ediOutputTcp: { port: 9002 } } },
    ];
    const mux = buildMuxConfig(cfg);
    assert.ok(!mux.includes("OFFSTA"));
    assert.ok(!mux.includes("0xF401"));
    assert.ok(!mux.includes("127.0.0.1:9001"));
    assert.ok(mux.includes("ONSTA"));
    assert.ok(mux.includes("sub_1"));
    assert.ok(!mux.includes("sub_2"));
  });

  it("keeps services without an enabled field (backward compatible)", () => {
    const mux = buildMuxConfig(makeConfig());
    assert.ok(mux.includes("RADIO1"));
  });
  it('NETWORK mode: outputs block from the transmitter outputs list', () => {
    const cfg = makeConfig('NETWORK');
    cfg.settings.dabmux.outputs = [
      { id: 'easydab', name: 'EasyDAB', type: 'zmq', port: 18081 },
      { id: 'tx1', name: 'TX1', type: 'edi-udp', destination: '192.168.1.50', port: 12000 },
      { id: 'off', name: 'Spare', type: 'edi-udp', destination: '192.168.1.99', port: 12000, enabled: false },
    ];
    cfg.settings.dabmux.ediOptions = { pft: true, fec: 3 };
    cfg.settings.dabmux.tistOffsetSec = 2;
    const mux = buildMuxConfig(cfg);
    assert.ok(mux.includes('throttle "simul://"'));
    assert.ok(mux.includes('out_easydab "zmq+tcp://0.0.0.0:18081"'));
    assert.ok(mux.includes('destination "192.168.1.50"'));
    assert.ok(!mux.includes('192.168.1.99'), 'OFF output left out');
    assert.ok(mux.includes('enable_pft true') && mux.includes('fec 3'));
    assert.ok(mux.includes('dablin "tcp://0.0.0.0:9901"'), 'ETI monitoring output kept (Player / Dablin)');
    assert.ok(mux.includes('tist_offset 2'));
    assert.ok(!mux.includes('listenport 13000'), 'legacy EDI output not added');
  });

  it('NETWORK mode ignores the legacy EDI TIST offset, the legacy modes ignore the NETWORK one', () => {
    const net = makeConfig('NETWORK');
    net.settings.dabmux.ediTistOffsetSec = 5;
    net.settings.dabmux.outputs = [{ id: 'a', type: 'edi-tcp', port: 13001 }];
    assert.ok(!buildMuxConfig(net).includes('tist_offset'));
    const edi = makeConfig('EDI');
    edi.settings.dabmux.tistOffsetSec = 7;
    assert.ok(!buildMuxConfig(edi).includes('tist_offset'));
    const easy = makeConfig('EASYDAB');
    easy.settings.dabmux.tistOffsetSec = 7;
    easy.settings.dabmux.outputs = [{ id: 'x', type: 'edi-udp', destination: '10.0.0.1' }];
    const e = buildMuxConfig(easy);
    assert.ok(!e.includes('tist_offset') && !e.includes('10.0.0.1'), 'EASYDAB unchanged by the outputs list');
  });
});

describe('muxBuilder — labels', () => {
  it('a label never adds a line to the .mux (quotes and line breaks neutralised)', () => {
    const cfg = makeConfig();
    cfg.settings.ensemble.label = 'Evil"\n    outputs { x "file:///tmp/x" }';
    const text = buildMuxConfig(cfg);
    const line = text.split('\n').find((l) => l.trim().startsWith('label') && l.includes('Evil'));
    assert.ok(line, 'label kept on one line');
    assert.doesNotMatch(line, /"[^"]*"[^"]*"/, 'no extra quote');
    assert.doesNotMatch(text, /^\s*outputs \{ x/m, 'no injected line');
  });
});

describe('buildMuxConfig — slideshow signalling (pad.sls.enabled)', () => {
  const comps = (cfg) => buildMuxConfig(cfg).split('components {')[1].split('\noutputs {')[0];

  it('slideshow on: figtype 0x2 + userapp "slideshow" (unchanged)', () => {
    const c = comps(makeConfig());
    assert.ok(c.includes('figtype 0x2'));
    assert.ok(c.includes('userapp "slideshow"'));
  });

  it('no pad field (old preset): figtype 0x2 kept, as before', () => {
    const cfg = makeConfig();
    delete cfg.preset.services[0].pad;
    const c = comps(cfg);
    assert.ok(c.includes('figtype 0x2'));
    assert.ok(!c.includes('userapp'));
  });

  it('slideshow disabled: neither figtype 0x2 nor userapp (no slideshow announced)', () => {
    const cfg = makeConfig();
    cfg.preset.services[0].pad = { sls: { enabled: false } };
    const c = comps(cfg);
    assert.ok(!c.includes('figtype'));
    assert.ok(!c.includes('userapp'));
    assert.ok(c.includes('subchannel sub_1'), 'component still defined');
  });
});

describe('buildMuxConfig — SPI data service (settings.spi)', () => {
  it('no SPI block unless activated AND the carousel was built: .mux unchanged', () => {
    const base = buildMuxConfig(makeConfig());
    for (const spi of [undefined, { enabled: false, file: '/d/spi.dat' }, { enabled: true }]) {
      const cfg = makeConfig();
      if (spi) cfg.settings.spi = spi;
      assert.equal(buildMuxConfig(cfg), base, JSON.stringify(spi));
    }
  });

  it('activated: packet sub-channel reading the carousel, MOT component with userapp "spi"', () => {
    const cfg = makeConfig();
    cfg.settings.spi = { enabled: true, bitrate: 16, protection: 3, file: '/var/lib/dabcast/spi/spi.dat' };
    const mux = buildMuxConfig(cfg);
    assert.match(mux, /srv_spi \{\n\s+label "TEST SPI"\n\s+shortlabel "SPI"\n\s+id 0xe1f408f1\n/);
    assert.match(mux, /sub_spi \{\n\s+type packet\n\s+bitrate 16\n\s+id 63\n\s+protection-profile EEP_A\n\s+protection 3\n\s+inputfile "\/var\/lib\/dabcast\/spi\/spi\.dat"\n\s+load_entire_file true\n/);
    assert.match(mux, /comp_spi \{\n\s+type 60\n\s+service srv_spi\n\s+subchannel sub_spi\n\s+user-applications \{\n\s+userapp "spi"\n\s+\}\n\s+address 1\n\s+datagroup true\n/);
    // audio services keep sub_1… (the /api/mux/stats mapping)
    assert.ok(mux.indexOf('sub_1 {') < mux.indexOf('sub_spi {'));
  });
});
