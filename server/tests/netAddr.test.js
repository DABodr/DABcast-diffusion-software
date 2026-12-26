import test from 'node:test';
import assert from 'node:assert/strict';
import { plainIp, defaultRouteIface, pickLocalIp } from '../src/utils/netAddr.js';

const HEAD = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n';
const v4 = (address, internal = false) => [{ address, family: 'IPv4', internal }];
const CARDS = { lo: v4('127.0.0.1', true), eth0: v4('10.0.0.1'), wlan0: v4('192.168.1.85') };

test('local address: card of the default route, not the first one listed', () => {
  const route = `${HEAD}eth0\t0000000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\nwlan0\t00000000\tFE01A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n`;
  assert.equal(defaultRouteIface(route), 'wlan0');
  assert.equal(pickLocalIp(CARDS, route), '192.168.1.85');
});

test('local address: two default routes = lowest metric; none = first external card', () => {
  const two = `${HEAD}eth0\t00000000\t010A0A0A\t0003\t0\t0\t700\t00000000\t0\t0\t0\nwlan0\t00000000\tFE01A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n`;
  assert.equal(pickLocalIp(CARDS, two), '192.168.1.85');
  assert.equal(pickLocalIp(CARDS, ''), '10.0.0.1');
  assert.equal(pickLocalIp({}, ''), '127.0.0.1');
});

test('IPv4 seen through an IPv6 socket', () => {
  assert.equal(plainIp('::ffff:192.168.1.5'), '192.168.1.5');
  assert.equal(plainIp('::1'), '::1');
});
