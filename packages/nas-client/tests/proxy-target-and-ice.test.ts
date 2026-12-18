import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NAS_VIRTUAL_IP,
  parseDefaultGatewayFromProcNetRoute,
  resolveProxyTargets,
} from '../src/utils/proxy-target.js';
import { normalizeIceCandidate } from '@cloud-dock/shared';

test('resolveProxyTargets passes real hosts through unchanged', () => {
  assert.equal(NAS_VIRTUAL_IP, '100.64.0.1');
  assert.deepEqual(resolveProxyTargets('192.168.1.10', { env: {}, inContainer: true, hostNetwork: false }), ['192.168.1.10']);
  assert.deepEqual(resolveProxyTargets('10.0.0.5', { env: {}, inContainer: true, hostNetwork: false }), ['10.0.0.5']);
  assert.deepEqual(resolveProxyTargets('172.25.0.3', { env: {}, inContainer: true, hostNetwork: false }), ['172.25.0.3']);
  assert.deepEqual(resolveProxyTargets('100.64.0.2', { env: {}, inContainer: true, hostNetwork: false }), ['100.64.0.2']);
  assert.deepEqual(resolveProxyTargets('100.64.0.10', { env: {}, inContainer: true, hostNetwork: false }), ['100.64.0.10']);
  assert.deepEqual(resolveProxyTargets('100.64.0.1.local', { env: {}, inContainer: true, hostNetwork: false }), ['100.64.0.1.local']);
  assert.deepEqual(resolveProxyTargets('nas.local', { env: {}, inContainer: true, hostNetwork: false }), ['nas.local']);
});

test('resolveProxyTargets expands the NAS virtual IP: loopback, then docker gateway, then host.docker.internal', () => {
  const targets = resolveProxyTargets('100.64.0.1', {
    env: {},
    inContainer: true,
    hostNetwork: false,
    defaultGateway: '172.18.0.1',
  });
  assert.deepEqual(targets, ['127.0.0.1', '172.18.0.1', 'host.docker.internal']);
});

test('resolveProxyTargets puts explicit NAS host env between loopback and the docker gateway', () => {
  const targets = resolveProxyTargets('100.64.0.1', {
    env: { CLOUD_DOCK_NAS_HOST: '192.168.1.50, 192.168.1.51', NAS_HOST: '192.168.1.50' },
    inContainer: true,
    hostNetwork: false,
    defaultGateway: '172.18.0.1',
  });
  assert.deepEqual(targets, [
    '127.0.0.1',
    '192.168.1.50',
    '192.168.1.51',
    '172.18.0.1',
    'host.docker.internal',
  ]);
});

test('resolveProxyTargets uses only loopback on bare metal (gateway is the router)', () => {
  const targets = resolveProxyTargets('100.64.0.1', {
    env: {},
    inContainer: false,
    hostNetwork: true,
    defaultGateway: '192.168.1.1',
  });
  assert.deepEqual(targets, ['127.0.0.1']);
});

test('resolveProxyTargets in a host-network container never uses the gateway', () => {
  const targets = resolveProxyTargets('100.64.0.1', {
    env: {},
    inContainer: true,
    hostNetwork: true,
    defaultGateway: '192.168.1.1',
  });
  // network_mode: host → 127.0.0.1 is the NAS host; the default gateway is the router.
  assert.deepEqual(targets, ['127.0.0.1']);
});

test('resolveProxyTargets honors explicit NAS host env on bare metal and host network', () => {
  assert.deepEqual(
    resolveProxyTargets('100.64.0.1', { env: { NAS_HOST: '192.168.1.50' }, inContainer: false, hostNetwork: true }),
    ['127.0.0.1', '192.168.1.50']
  );
  assert.deepEqual(
    resolveProxyTargets('100.64.0.1', { env: { CLOUD_DOCK_NAS_HOST: '172.17.0.1' }, inContainer: true, hostNetwork: true }),
    ['127.0.0.1', '172.17.0.1']
  );
});

test('parseDefaultGatewayFromProcNetRoute decodes little-endian hex gateway', () => {
  const table = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
    'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
  ].join('\n');
  assert.equal(parseDefaultGatewayFromProcNetRoute(table), '172.18.0.1');
});

test('parseDefaultGatewayFromProcNetRoute returns undefined when there is no default route', () => {
  const table = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
  ].join('\n');
  assert.equal(parseDefaultGatewayFromProcNetRoute(table), undefined);
});

test('normalizeIceCandidate fills both sdpMid and sdpMLineIndex for react-native-webrtc', () => {
  const normalized = normalizeIceCandidate({ candidate: 'candidate:1 1 udp 2122 192.168.1.2 5000 typ host' });
  assert.ok(normalized);
  assert.equal(normalized.candidate, 'candidate:1 1 udp 2122 192.168.1.2 5000 typ host');
  assert.equal(normalized.sdpMid, '0');
  assert.equal(normalized.sdpMLineIndex, 0);
});

test('normalizeIceCandidate preserves valid sdpMid and sdpMLineIndex', () => {
  const normalized = normalizeIceCandidate({
    candidate: 'candidate:2 1 udp 2122 10.0.0.2 5001 typ srflx',
    sdpMid: '0',
    sdpMLineIndex: 3,
  });
  assert.deepEqual(normalized, {
    candidate: 'candidate:2 1 udp 2122 10.0.0.2 5001 typ srflx',
    sdpMid: '0',
    sdpMLineIndex: 3,
  });
});

test('normalizeIceCandidate sanitizes invalid mLineIndex and empty sdpMid', () => {
  assert.equal(normalizeIceCandidate({ candidate: 'x', sdpMid: '', sdpMLineIndex: -1 })?.sdpMid, '0');
  assert.equal(normalizeIceCandidate({ candidate: 'x', sdpMid: '', sdpMLineIndex: -1 })?.sdpMLineIndex, 0);
  assert.equal(normalizeIceCandidate({ candidate: 'x', sdpMLineIndex: 1.5 as any })?.sdpMLineIndex, 0);
  assert.equal(normalizeIceCandidate({ candidate: 'x', sdpMLineIndex: 2147483648 })?.sdpMLineIndex, 0);
});

test('normalizeIceCandidate rejects missing or malformed candidates', () => {
  assert.equal(normalizeIceCandidate(undefined), undefined);
  assert.equal(normalizeIceCandidate(null), undefined);
  assert.equal(normalizeIceCandidate({} as any), undefined);
  assert.equal(normalizeIceCandidate({ candidate: '' }), undefined);
  assert.equal(normalizeIceCandidate({ candidate: 123 } as any), undefined);
});
