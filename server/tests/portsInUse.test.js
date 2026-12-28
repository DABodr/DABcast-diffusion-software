import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { muxListenPorts, takenMuxPorts } from '../src/utils/portsInUse.js';
import { dabmuxErrorLine } from '../src/appState.js';

const MUX = `general {
    managementport 12720
}
remotecontrol {
    telnetport 12721
    zmqendpoint tcp://lo:12722
}
subchannels {
    sub_1 {
        inputuri "tcp://127.0.0.1:9001"
        zmq-buffer 40
    }
    sub_2 {
        inputuri "udp://:9002"
    }
}
outputs {
    zmq "zmq+tcp://0.0.0.0:18081"
    edi { destinations { t { listenport 13000 } } }
    listenport 13001
}`;
const HEAD = '  sl  local_address rem_address   st\n';

describe('ports taken by another program (odr-dabmux cannot start)', () => {
  it('lists the ports odr-dabmux listens on', () => {
    assert.deepEqual(muxListenPorts(MUX), { tcp: [12720, 12721, 12722, 9001, 18081, 13001], udp: [9002] });
  });
  it('keeps the ones already bound: TCP listening only, IPv4 and IPv6, UDP', () => {
    const hex = (p) => p.toString(16).toUpperCase().padStart(4, '0');
    const files = {
      '/proc/net/tcp': `${HEAD}   0: 0100007F:${hex(9001)} 00000000:0000 0A x\n   1: 0100007F:${hex(12720)} 0100007F:1111 01 x\n`,
      '/proc/net/tcp6': `${HEAD}   0: 00000000000000000000000000000000:${hex(18081)} 0:0000 0A x\n`,
      '/proc/net/udp': `${HEAD}   0: 00000000:${hex(9002)} 00000000:0000 07 x\n`
    };
    assert.deepEqual(takenMuxPorts(MUX, (f) => files[f] || ''), [9001, 18081, 9002]);
    assert.deepEqual(takenMuxPorts(MUX, () => ''), []);
  });
  it('the reason is found behind a piece of date (odr-dabmux 5.1)', () => {
    assert.equal(dabmuxErrorLine('2026  what():  Address already in use'), 'Address already in use');
    assert.equal(dabmuxErrorLine('what():  Address already in use'), 'Address already in use');
    assert.equal(dabmuxErrorLine('2026-12-28Z13:26:13 ERROR ZMQ RC error: Address already in use'), null);   // not fatal
  });
});
