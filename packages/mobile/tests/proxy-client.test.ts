import assert from 'node:assert/strict';
import test from 'node:test';
import { ProxyClient, type ProxyClientBridge } from '../src/network/proxy-client.ts';

function makeBridge() {
  const calls: string[] = [];
  const sent: { streamId: string; dataBase64: string }[] = [];
  const bridge: ProxyClientBridge = {
    sendProxyPacket: async (streamId, dataBase64) => {
      calls.push(`data:${streamId}`);
      sent.push({ streamId, dataBase64 });
      return { success: true };
    },
    closeProxyStream: async (streamId) => {
      calls.push(`close:${streamId}`);
      return { success: true };
    },
    confirmProxyStream: async (streamId) => {
      calls.push(`confirm:${streamId}`);
      return { success: true };
    },
    resetProxyStream: async (streamId) => {
      calls.push(`reset:${streamId}`);
      return { success: true };
    },
  };
  return { bridge, calls, sent };
}

function toBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('ProxyClient does not confirm or forward data before the NAS sends proxy_connected', async () => {
  const { bridge, calls, sent } = makeBridge();
  const connects: any[] = [];
  const client = new ProxyClient({
    bridge,
    onProxyConnect: (streamId, host, port) => connects.push({ streamId, host, port }),
    onProxyData: () => {},
    onProxyClose: () => {},
  });

  client.handleNativeConnect('s1', '100.64.0.1', 3000);
  assert.deepEqual(connects, [{ streamId: 's1', host: '100.64.0.1', port: 3000 }]);
  assert.deepEqual(calls, [], 'SYN must not complete the local handshake by itself');

  // Remote data arriving before proxy_connected must be dropped, not injected.
  client.handleRemoteData('s1', new Uint8Array([1, 2, 3]).buffer);
  await tick();
  assert.deepEqual(calls, [], 'data before proxy_connected must not be forwarded to TUN');

  // NAS confirms: only now should confirmProxyStream be called.
  client.handleRemoteConnect('s1');
  await tick();
  assert.deepEqual(calls, ['confirm:s1']);

  // Data after confirmation is forwarded.
  client.handleRemoteData('s1', new Uint8Array([104, 105]).buffer);
  await tick();
  assert.deepEqual(calls, ['confirm:s1', 'data:s1']);
  assert.equal(Buffer.from(sent[0].dataBase64, 'base64').toString(), 'hi');
});

test('ProxyClient resets the local stream with RST when NAS reports proxy_error before connect', async () => {
  const { bridge, calls } = makeBridge();
  const events: string[] = [];
  const client = new ProxyClient({
    bridge,
    onProxyConnect: () => {},
    onProxyData: () => {},
    onProxyClose: () => {},
  });
  client.on('error', (streamId) => events.push(streamId));

  client.handleNativeConnect('s2', '100.64.0.1', 3000);
  client.handleRemoteError('s2');
  await tick();

  assert.deepEqual(calls, ['reset:s2'], 'failed connect must reset the pending local handshake');
  assert.deepEqual(events, ['s2']);
});

test('ProxyClient closes a connected stream when NAS reports proxy_error later', async () => {
  const { bridge, calls } = makeBridge();
  const client = new ProxyClient({
    bridge,
    onProxyConnect: () => {},
    onProxyData: () => {},
    onProxyClose: () => {},
  });

  client.handleNativeConnect('s3', '100.64.0.1', 3000);
  client.handleRemoteConnect('s3');
  await tick();
  client.handleRemoteError('s3');
  await tick();

  assert.deepEqual(calls, ['confirm:s3', 'close:s3']);
});

test('ProxyClient closes the local stream on remote close and sends FIN', async () => {
  const { bridge, calls } = makeBridge();
  const client = new ProxyClient({
    bridge,
    onProxyConnect: () => {},
    onProxyData: () => {},
    onProxyClose: () => {},
  });

  client.handleNativeConnect('s4', '192.168.1.10', 80);
  client.handleRemoteConnect('s4');
  await tick();
  client.handleRemoteClose('s4');
  await tick();

  assert.deepEqual(calls, ['confirm:s4', 'close:s4']);
  // Data arriving after close must be ignored.
  client.handleRemoteData('s4', new Uint8Array([1]).buffer);
  await tick();
  assert.deepEqual(calls, ['confirm:s4', 'close:s4']);
});

test('ProxyClient forwards local payload as base64 to the WebRTC layer', async () => {
  const { bridge } = makeBridge();
  const outgoing: ArrayBuffer[] = [];
  const client = new ProxyClient({
    bridge,
    onProxyConnect: () => {},
    onProxyData: (_id, data) => outgoing.push(data),
    onProxyClose: () => {},
  });

  client.handleNativeConnect('s5', '100.64.0.1', 3000);
  client.handleNativeData('s5', toBase64('GET / HTTP/1.0\r\n\r\n'));
  await tick();

  assert.equal(outgoing.length, 1);
  assert.equal(Buffer.from(outgoing[0]).toString(), 'GET / HTTP/1.0\r\n\r\n');
});
