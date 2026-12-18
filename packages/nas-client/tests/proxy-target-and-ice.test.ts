import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProxyTargetHost, NAS_VIRTUAL_IP } from '../src/utils/proxy-target.js';
import { normalizeIceCandidate } from '@cloud-dock/shared';

test('resolveProxyTargetHost maps only the NAS virtual IP to loopback', () => {
  assert.equal(NAS_VIRTUAL_IP, '100.64.0.1');
  assert.equal(resolveProxyTargetHost('100.64.0.1'), '127.0.0.1');
  // LAN addresses, other mesh IPs, hostnames and lookalikes must be untouched.
  assert.equal(resolveProxyTargetHost('192.168.1.10'), '192.168.1.10');
  assert.equal(resolveProxyTargetHost('10.0.0.5'), '10.0.0.5');
  assert.equal(resolveProxyTargetHost('172.25.0.3'), '172.25.0.3');
  assert.equal(resolveProxyTargetHost('100.64.0.2'), '100.64.0.2');
  assert.equal(resolveProxyTargetHost('100.64.0.10'), '100.64.0.10');
  assert.equal(resolveProxyTargetHost('100.64.0.1.local'), '100.64.0.1.local');
  assert.equal(resolveProxyTargetHost('nas.local'), 'nas.local');
  assert.equal(resolveProxyTargetHost(''), '');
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
