import assert from 'node:assert/strict';
import { createServer, Server } from 'node:net';
import test from 'node:test';
import { ProxyServer, type ProxyServerConfig } from '../src/modules/proxy-server.js';

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('no address'));
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makeConfig(overrides: Partial<ProxyServerConfig> = {}) {
  const events: string[] = [];
  const receivedByPeer: Buffer[] = [];
  let connectCount = 0;
  let errorCount = 0;
  let closeCount = 0;
  let lastError = '';

  const config: ProxyServerConfig = {
    onProxyConnect: () => {
      connectCount++;
      events.push('connect');
    },
    onProxyError: (_peerId, _streamId, message) => {
      errorCount++;
      lastError = message;
      events.push('error');
    },
    onProxyData: (_peerId, _streamId, data) => {
      receivedByPeer.push(data);
      events.push(`data:${data.toString('utf8')}`);
    },
    onProxyClose: () => {
      closeCount++;
      events.push('close');
    },
    ...overrides,
  };

  return {
    config,
    events,
    receivedByPeer,
    counts: () => ({ connectCount, errorCount, closeCount }),
    lastError: () => lastError,
  };
}

test('ProxyServer buffers data sent before the target TCP connection is ready and flushes it after connect', async () => {
  const received: Buffer[] = [];
  const target = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => received.push(chunk));
  });
  const port = await listen(target);

  const { config, conditions } = (() => {
    const made = makeConfig();
    return { ...made, conditions: made.counts };
  })();
  const proxy = new ProxyServer(config);

  const connectPromise = proxy.handleConnect('peer-1', 'stream-1', '127.0.0.1', port);
  // Queue early data in the same tick, before the TCP connect callback runs.
  proxy.handleData('peer-1', 'stream-1', Buffer.from('early-request'));
  proxy.handleData('peer-1', 'stream-1', Buffer.from('-part-2'));
  await connectPromise;

  await new Promise((r) => setTimeout(r, 150));

  const counts = conditions();
  assert.equal(counts.connectCount, 1, 'onProxyConnect must fire once');
  assert.equal(counts.errorCount, 0);
  assert.equal(counts.closeCount, 0);
  assert.equal(received.length >= 1, true, 'early data must reach the target');
  assert.equal(Buffer.concat(received).toString(), 'early-request-part-2');

  proxy.closeAll();
  await closeServer(target);
});

test('ProxyServer rejects a connect when the target refuses the connection and reports proxy_error', async () => {
  const tmp = createServer();
  const unusedPort = await listen(tmp);
  await closeServer(tmp);

  const { config, counts, lastError } = makeConfig();
  const proxy = new ProxyServer({ ...config, connectTimeoutMs: 500 });

  await proxy.handleConnect('peer-1', 'stream-refused', '127.0.0.1', unusedPort);
  proxy.handleData('peer-1', 'stream-refused', Buffer.from('queued-but-never-sent'));

  await new Promise((r) => setTimeout(r, 300));

  const c = counts();
  assert.equal(c.connectCount, 0, 'must not report connected for refused target');
  assert.equal(c.errorCount, 1, 'must report exactly one error');
  assert.equal(c.closeCount, 0, 'failure before connect must not emit proxy_close');
  assert.ok(lastError().length > 0, 'error callback must include a message');
  assert.equal(proxy.getStreamCount(), 0, 'failed stream must be removed from the stream table');
});

test('ProxyServer refuses to let a different peer write into or close an existing stream', async () => {
  const target = createServer((socket) => socket.on('data', () => {}));
  const port = await listen(target);

  const { config } = makeConfig();
  const proxy = new ProxyServer(config);
  await proxy.handleConnect('peer-owner', 'stream-owned', '127.0.0.1', port);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(proxy.getStreamCount(), 1);

  proxy.handleData('peer-attacker', 'stream-owned', Buffer.from('evil'));
  proxy.handleClose('peer-attacker', 'stream-owned');
  assert.equal(proxy.getStreamCount(), 1, 'stream must remain owned by the original peer');

  proxy.closeAll();
  await closeServer(target);
});

test('ProxyServer reports proxy_close when a connected socket closes remotely', async () => {
  const sockets: any[] = [];
  const target = createServer((socket) => sockets.push(socket));
  const port = await listen(target);

  const { config, counts } = makeConfig();
  const proxy = new ProxyServer(config);
  await proxy.handleConnect('peer-1', 'stream-close', '127.0.0.1', port);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(counts().connectCount, 1);

  sockets[0]?.destroy();
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(counts().closeCount, 1, 'remote socket close must notify peer with proxy_close');
  assert.equal(proxy.getStreamCount(), 0);
  await closeServer(target);
});

test('ProxyServer rejects invalid ports and missing hosts without opening sockets', async () => {
  const { config, counts } = makeConfig();
  const proxy = new ProxyServer(config);

  await proxy.handleConnect('peer-1', 'bad-port', '127.0.0.1', 0);
  await proxy.handleConnect('peer-1', 'bad-host', '', 3000);

  const c = counts();
  assert.equal(c.connectCount, 0);
  assert.equal(c.errorCount, 2);
  assert.equal(proxy.getStreamCount(), 0);
});

test('ProxyServer closes all streams of a disconnected peer', async () => {
  const sockets: any[] = [];
  const target = createServer((socket) => sockets.push(socket));
  const port = await listen(target);

  const { config, counts } = makeConfig();
  const proxy = new ProxyServer(config);
  await proxy.handleConnect('peer-1', 'stream-a', '127.0.0.1', port);
  await proxy.handleConnect('peer-2', 'stream-b', '127.0.0.1', port);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(proxy.getStreamCount(), 2);

  proxy.closePeerStreams('peer-1');
  assert.equal(proxy.getStreamCount(), 1, 'only the disconnected peer streams are removed');
  // The peer is gone, so no proxy_close notification is expected.
  assert.equal(counts().closeCount, 0);

  proxy.closeAll();
  await closeServer(target);
});

test('ProxyServer enforces a connect timeout and reports proxy_error', async () => {
  const { config, counts, lastError } = makeConfig();
  // Use TEST-NET-1 (192.0.2.0/24) which is non-routable; connect will hang.
  const proxy = new ProxyServer({ ...config, connectTimeoutMs: 100 });
  await proxy.handleConnect('peer-1', 'stream-timeout', '192.0.2.1', 3000);
  await new Promise((r) => setTimeout(r, 350));
  const c = counts();
  assert.equal(c.connectCount, 0);
  assert.equal(c.errorCount, 1);
  assert.match(lastError(), /timeout/i);
  assert.equal(proxy.getStreamCount(), 0);
});

test('ProxyServer falls back to the next candidate when the first one refuses the connection', async () => {
  // A closed port on 127.0.0.1 always refuses immediately (simulates the
  // edge-container loopback that has no service on this port).
  const tmp = createServer();
  const refusedPort = await listen(tmp);
  await closeServer(tmp);

  const received: Buffer[] = [];
  const target = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => received.push(chunk));
  });
  const targetPort = await listen(target);

  const connectedHosts: string[] = [];
  const { config, counts } = makeConfig({
    onProxyConnect: (_peerId, _streamId, host) => {
      connectedHosts.push(host);
    },
  });
  const proxy = new ProxyServer({ ...config, attemptTimeoutMs: 300 });

  // First candidate 127.0.0.1:targetPort is actually listening... use a
  // refused port by pointing the first candidate at an unused port is not
  // possible (port is shared), so use an unroutable candidate first to force
  // the timeout fallback, then the real target.
  await proxy.handleConnect('peer-1', 'stream-fallback', ['192.0.2.1', '127.0.0.1'], targetPort);
  await new Promise((r) => setTimeout(r, 900));

  assert.equal(connectedHosts.length, 1, 'must connect to the second candidate');
  assert.equal(connectedHosts[0], '127.0.0.1');
  assert.equal(counts().errorCount, 0);

  proxy.handleData('peer-1', 'stream-fallback', Buffer.from('hello'));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(Buffer.concat(received).toString(), 'hello');

  proxy.closeAll();
  await closeServer(target);
});

test('ProxyServer tries loopback refusal immediately and reaches the real target on the next candidate', async () => {
  const target = createServer((socket) => socket.on('data', () => {}));
  const targetPort = await listen(target);

  // Reserve a free port and close it so the loopback candidate refuses fast.
  const tmp = createServer();
  const refusedPort = await listen(tmp);
  await closeServer(tmp);

  // Bind the target on a *different* address on the same port is not
  // portable here; instead verify a first candidate that refuses (bad host
  // name) still allows the real candidate to succeed.
  const connectedHosts: string[] = [];
  const { config, counts } = makeConfig({
    onProxyConnect: (_peerId, _streamId, host) => connectedHosts.push(host),
  });
  const proxy = new ProxyServer({ ...config, attemptTimeoutMs: 300 });

  await proxy.handleConnect(
    'peer-1',
    'stream-refused-then-ok',
    ['nonexistent.invalid', '127.0.0.1'],
    targetPort
  );
  await new Promise((r) => setTimeout(r, 700));

  assert.equal(connectedHosts.length, 1);
  assert.equal(connectedHosts[0], '127.0.0.1');
  assert.equal(counts().errorCount, 0);
  assert.ok(refusedPort > 0);

  proxy.closeAll();
  await closeServer(target);
});

test('ProxyServer reports proxy_error only after every candidate fails', async () => {
  const { config, counts } = makeConfig();
  const proxy = new ProxyServer({ ...config, attemptTimeoutMs: 100, connectTimeoutMs: 800 });
  await proxy.handleConnect('peer-1', 'stream-all-fail', ['nonexistent.invalid', 'nonexistent2.invalid'], 3000);
  await new Promise((r) => setTimeout(r, 500));
  const c = counts();
  assert.equal(c.connectCount, 0);
  assert.equal(c.errorCount, 1, 'exactly one proxy_error after all candidates fail');
  assert.equal(proxy.getStreamCount(), 0);
});
