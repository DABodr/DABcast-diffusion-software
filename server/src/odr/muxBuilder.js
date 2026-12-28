import { buildOutputLines } from './outputs.js';
import { DAB_FREQ_TABLE } from '../defaults.js';
import { normalizeSpiSettings, spiDataServiceId, SPI_PACKET_ADDRESS, SPI_SUBCHANNEL_ID } from '../spi.js';

function escapeLabel(value) {
  // no quote and no line break / control character: a label must never add a line to the .mux
  return String(value ?? '').replace(/"/g, "'").replace(/[\u0000-\u001f\u007f]/g, ' ');
}

const hex4 = (v) => `0x${String(v).replace(/^0x/i, '').toUpperCase().padStart(4, '0')}`;

// Service linking (svc.linking, validate.js normalizeLinking): one linkage set per service ON with links
// (FIG 0/6, keyservice srv_N), FM frequencies and DAB channels (FIG 0/21), DAB services on other
// ensembles (FIG 0/24, other-services). Nothing declared → no line: the .mux stays byte-identical.
// Syntax: ODR-DabMux doc/servicelinking.mux (same in 4.4.1, 5.1.0 and 5.5.1).
export function buildLinkingLines(sortedServices, ensembleIdHex) {
  const sets = sortedServices.map((svc, idx) => ({ svc, srv: `srv_${idx + 1}`, l: svc.linking }))
    .filter(({ l }) => l?.enabled && l.lsn >= 1 && l.lsn <= 0xFFF && (l.fm?.length || l.dab?.length));
  if (!sets.length) return [];
  const ownEid = hex4(ensembleIdHex || '0');
  const out = ['linking {'];
  for (const { srv, l } of sets) {
    out.push(`    set_${srv} {`, `        lsn 0x${l.lsn.toString(16).toUpperCase()}`, `        hard ${l.hard ? 'true' : 'false'}`,
      '        active true', '        international false', `        keyservice ${srv}`, '        list {');
    (l.fm || []).forEach((f, i) => out.push(`            fm_${i + 1} {`, '                type fm', `                id ${hex4(f.pi)}`, '            }'));
    (l.dab || []).forEach((d, i) => out.push(`            dab_${i + 1} {`, '                type dab', `                id ${hex4(d.sid)}`, '            }'));
    out.push('        }', '    }');
  }
  out.push('}', '');
  // FIG 0/21: one entry per FM PI / DAB ensemble (database key), frequencies merged
  const fmFreqs = new Map(), dabFreqs = new Map();
  for (const { l } of sets) {
    for (const f of l.fm || []) if (f.freqs?.length) {
      const k = hex4(f.pi); const list = fmFreqs.get(k) || [];
      for (const v of f.freqs) if (!list.includes(v) && list.length < 8) list.push(v);
      fmFreqs.set(k, list);
    }
    for (const d of l.dab || []) if (d.channel && DAB_FREQ_TABLE[d.channel]) {
      const k = hex4(d.eid); const list = dabFreqs.get(k) || [];
      const mhz = DAB_FREQ_TABLE[d.channel] / 1e6;
      if (!list.includes(mhz)) list.push(mhz);
      dabFreqs.set(k, list);
    }
  }
  if (fmFreqs.size || dabFreqs.size) {
    out.push('frequency_information {');
    for (const [eid, list] of dabFreqs) {
      out.push(`    fi_dab_${eid.slice(2)} {`, `        oe ${eid === ownEid ? 'false' : 'true'}`, '        range_modulation dab', `        eid ${eid}`,
        '        continuity true', '        frequencies {');
      list.forEach((mhz, i) => out.push(`            freq_${i + 1} {`, '                signal_mode_1 true', '                adjacent false',
        `                frequency ${mhz.toFixed(3)}`, '            }'));
      out.push('        }', '    }');
    }
    for (const [pi, list] of fmFreqs) {
      out.push(`    fi_fm_${pi.slice(2)} {`, '        range_modulation fm', `        pi_code ${pi}`, '        continuity true',
        `        frequencies "${list.map((v) => v.toFixed(1)).join(' ')}"`, '    }');
    }
    out.push('}', '');
  }
  // FIG 0/24: services of this ensemble also on another one (OE=0, own EId added) first, then foreign ones
  const own = new Map(), foreign = new Map();
  for (const { svc, l } of sets) {
    const sidOwn = hex4(svc.identity?.serviceIdHex || svc.identity?.pi || svc.id);
    for (const d of l.dab || []) {
      const sid = hex4(d.sid), map = sid === sidOwn ? own : foreign;
      const list = map.get(sid) || (sid === sidOwn ? [ownEid] : []);
      if (!list.includes(hex4(d.eid))) list.push(hex4(d.eid));
      map.set(sid, list);
    }
  }
  if (own.size || foreign.size) {
    out.push('other-services {');
    for (const [sid, list] of [...own, ...foreign]) {
      out.push(`    os_${sid.slice(2)} {`, `        id ${sid}`, `        other_ensembles "${list.join(',')}"`, '    }');
    }
    out.push('}', '');
  }
  return out;
}

export function buildMuxConfig({ settings, preset }) {
  const e = settings.ensemble;
  const txMode = (settings.dabmux?.txMode || 'EASYDAB').toUpperCase();

  // Sort services by ui.order for mux generation.
  // Services explicitly disabled (enabled === false) are left out of the multiplex (off air, CU freed).
  // Keep in sync with the sub_N mapping of /api/mux/stats in index.js.
  const sortedServices = [...preset.services].filter((s) => s.enabled !== false).sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0));
  // SPI data service (page "SPI"): only when activated AND its carousel file was built (settings.spi.file).
  // Added after the audio services: sub_1…sub_N (and /api/mux/stats) are unchanged.
  const spi = settings.spi?.enabled === true && settings.spi?.file ? normalizeSpiSettings(settings.spi) : null;

  const lines = [];
  lines.push('general {');
  lines.push('    dabmode 1');
  lines.push('    nbframes 0');
  lines.push('    syslog false');
  lines.push('    writescca false');
  lines.push('    tist true');
  if (txMode === 'EDI' || txMode === 'NETWORK') {
    // NETWORK mode: its own offset (tistOffsetSec), the legacy EDI mode keeps ediTistOffsetSec
    const tistOffset = Number(txMode === 'NETWORK' ? settings.dabmux?.tistOffsetSec : settings.dabmux?.ediTistOffsetSec);
    if (Number.isFinite(tistOffset) && tistOffset > 0) {
      lines.push(`    tist_offset ${tistOffset}`);
    }
  }
  if (settings.dabmux.managementPort) {
    lines.push(`    managementport ${settings.dabmux.managementPort}`);
  }
  lines.push('}');
  lines.push('');
  lines.push('remotecontrol {');
  lines.push(`    telnetport ${settings.dabmux.telnetPort}`);
  const zmqEndpoint = settings.dabmux.zmqEndpoint || `tcp://lo:${settings.dabmux.zmqPort || 12722}`;
  lines.push(`    zmqendpoint ${zmqEndpoint}`);
  lines.push('}');
  lines.push('');
  lines.push('ensemble {');
  lines.push(`    id ${e.idHex}`);
  lines.push(`    ecc ${e.eccHex}`);
  lines.push(`    label "${escapeLabel(e.label)}"`);
  lines.push(`    shortlabel "${escapeLabel(e.shortlabel)}"`);
  lines.push(`    international-table ${e.internationalTable}`);
  lines.push(`    local-time-offset ${e.localTimeOffset}`);
  lines.push('    reconfig-counter hash');
  lines.push('}');
  lines.push('');

  lines.push('services {');
  sortedServices.forEach((svc, idx) => {
    const key = `srv_${idx + 1}`;
    lines.push(`    ${key} {`);
    lines.push(`        label "${escapeLabel(svc.identity.ps16 || svc.identity.ps8)}"`);
    lines.push(`        shortlabel "${escapeLabel(svc.identity.ps8)}"`);
    lines.push(`        id ${svc.identity.serviceIdHex || `0x${svc.identity.pi}`}`);
    lines.push(`        pty ${svc.identity.pty ?? 10}`);
    lines.push(`        language ${svc.identity.languageHex || '0x0F'}`);
    lines.push('    }');
  });
  if (spi) {
    lines.push('    srv_spi {');
    lines.push(`        label "${escapeLabel(`${e.shortlabel || 'DAB'} SPI`.slice(0, 16))}"`);
    lines.push('        shortlabel "SPI"');
    lines.push(`        id ${spiDataServiceId(e)}`);
    lines.push('    }');
  }
  lines.push('}');
  lines.push('');

  lines.push('subchannels {');
  sortedServices.forEach((svc, idx) => {
    const key = `sub_${idx + 1}`;
    const port = svc.network.ediOutputTcp.port;
    const inputMode = (svc.input?.mode || '').toUpperCase();
    lines.push(`    ${key} {`);
    lines.push('        type dabplus');
    if (inputMode === 'ZMQ') {
      // Direct ZMQ input: external encoder pushes audio to dabmux
      lines.push('        inputproto zmq');
      lines.push(`        inputuri "tcp://0.0.0.0:${port}"`);
      lines.push(`        zmq-buffer ${svc.input.zmqBuffer ?? 40}`);
      lines.push(`        zmq-prebuffering ${svc.input.zmqPrebuffering ?? 20}`);
    } else if (inputMode === 'EDI') {
      // Direct EDI input: external encoder pushes EDI/UDP to dabmux, or connects to it over TCP
      // (input.ediTransport 'tcp': odr-dabmux listens on every interface, e.g. odr-audioenc -e tcp://mux:port)
      lines.push('        inputproto edi');
      lines.push(svc.input?.ediTransport === 'tcp' ? `        inputuri "tcp://0.0.0.0:${port}"` : `        inputuri "udp://:${port}"`);
      lines.push('        buffer-management prebuffering');
      // prebuffering > buffer: odr-dabmux (5.1.0, Edi::readFrame) computes a negative number of frames to drop
      // and loops for ever: whole multiplex frozen, process alive at 100 % CPU. Such settings get twice the prebuffer.
      const pre = Number(svc.input.zmqPrebuffering ?? 20), buf = Number(svc.input.zmqBuffer ?? 40);
      lines.push(`        buffer ${pre > buf ? pre * 2 : buf}`);
      lines.push(`        prebuffering ${pre}`);
    } else {
      // Default: ZMQ from local odr-audioenc (GSTREAMER / VLC modes)
      lines.push('        inputproto "zmq"');
      lines.push(`        inputuri "tcp://127.0.0.1:${port}"`);
      lines.push(`        zmq-buffer ${svc.input.zmqBuffer ?? 40}`);
      lines.push(`        zmq-prebuffering ${svc.input.zmqPrebuffering ?? 20}`);
    }
    lines.push(`        bitrate ${svc.dab.bitrateKbps}`);
    lines.push(`        id ${idx + 1}`);
    lines.push(`        protection ${svc.dab.protectionLevel ?? 3}`);
    if ((svc.dab.eepMode || 'A') === 'B') {
      lines.push('        protection-profile EEP_B');
    }
    lines.push('    }');
  });
  if (spi) {
    // packet mode, file read in loop; preloaded so DABcast can replace it while it is broadcast
    lines.push('    sub_spi {');
    lines.push('        type packet');
    lines.push(`        bitrate ${spi.bitrate}`);
    lines.push(`        id ${SPI_SUBCHANNEL_ID}`);
    lines.push('        protection-profile EEP_A');
    lines.push(`        protection ${spi.protection}`);
    lines.push(`        inputfile "${escapeLabel(settings.spi.file)}"`);
    lines.push('        load_entire_file true');
    lines.push('    }');
  }
  lines.push('}');
  lines.push('');

  lines.push('components {');
  sortedServices.forEach((svc, idx) => {
    const comp = `comp_${idx + 1}`;
    const srv = `srv_${idx + 1}`;
    const sub = `sub_${idx + 1}`;
    lines.push(`    ${comp} {`);
    lines.push(`        service ${srv}`);
    lines.push(`        subchannel ${sub}`);
    // figtype 0x2 alone makes odr-dabmux announce a slideshow (FIG 0/13): left out when the
    // service's slideshow is disabled, so receivers do not wait for images (missing field = on)
    if (svc.pad?.sls?.enabled !== false) lines.push('        figtype 0x2');
    if (svc.pad?.sls?.enabled) {
      lines.push('        user-applications {');
      lines.push('            userapp "slideshow"');
      lines.push('        }');
    }
    lines.push('    }');
  });
  if (spi) {
    lines.push('    comp_spi {');
    lines.push('        type 60');   // MOT
    lines.push('        service srv_spi');
    lines.push('        subchannel sub_spi');
    lines.push('        user-applications {');
    lines.push('            userapp "spi"');
    lines.push('        }');
    lines.push(`        address ${SPI_PACKET_ADDRESS}`);
    lines.push('        datagroup true');
    lines.push('    }');
  }
  lines.push('}');
  lines.push('');

  lines.push(...buildLinkingLines(sortedServices, e.idHex));

  lines.push('outputs {');
  if (txMode === 'NETWORK') {
    // Transmitter outputs list (odr/outputs.js) + throttle + raw ETI monitoring output (Player / Dablin)
    lines.push(...buildOutputLines(settings.dabmux?.outputs || [], {
      monitorIp: settings.dabmux?.easyDabOutput?.ip || '0.0.0.0',
      monitorPort: Number(settings.dabmux?.easyDabOutput?.netPort) || 9901,
      ediOptions: settings.dabmux?.ediOptions,
    }));
  } else if (txMode === 'USRP1') {
    lines.push('    stdout "fifo:///dev/stdout?type=raw"');
  } else if (txMode === 'EDI' || txMode === 'HACKRF') {
    const monitorIp = settings.dabmux?.easyDabOutput?.ip || '0.0.0.0';
    const monitorPort = Number(settings.dabmux?.easyDabOutput?.netPort) || 9901;
    lines.push('    throttle "simul://"');
    lines.push('    edi {');
    lines.push('        destinations {');
    lines.push('            webapp_tcp {');
    lines.push('                protocol tcp');
    lines.push(`                listenport ${settings.dabmux.ediTcpListenPort}`);
    lines.push('            }');
    lines.push('        }');
    if (txMode === 'EDI' && settings.dabmux?.ediPftEnabled === true) {
      const configuredFec = Number(settings.dabmux.ediFec);
      const fec = Number.isInteger(configuredFec) && configuredFec >= 0 ? configuredFec : 2;
      lines.push('        enable_pft true');
      lines.push(`        fec ${fec}`);
    }
    lines.push('    }');
    // Keep a raw ETI output dedicated to local monitoring. DABlin only accepts
    // EDI-AF directly, while transmitter compatibility may require EDI-PFT.
    lines.push(`    dablin "tcp://${monitorIp}:${monitorPort}"`);
  } else {
    // EASYDAB: ZMQ output
    const ip = settings.dabmux?.easyDabOutput?.ip || '0.0.0.0';
    const port = Number(settings.dabmux?.easyDabOutput?.port) || 18081;
    const netPort = Number(settings.dabmux?.easyDabOutput?.netPort) || 9901;
    lines.push('    throttle "simul://"');
    lines.push(`    zmq "zmq+tcp://${ip}:${port}"`);
    lines.push(`    net "tcp://${ip}:${netPort}"`);
  }
  lines.push('}');

  return lines.join('\n') + '\n';
}
