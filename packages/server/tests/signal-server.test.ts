import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Build an isolated SQLite database from the current Prisma schema so the
// test never touches the (possibly stale) development database.
const dir = mkdtempSync(join(tmpdir(), 'clouddock-signal-'));
const dbFile = join(dir, 'test.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.CLOUD_DOCK_TURN_URLS = '["turn:127.0.0.1:3478"]';
process.env.CLOUD_DOCK_TURN_SECRET = 'test-secret';

execFileSync(
  join(process.cwd(), 'node_modules', '.bin', 'prisma'),
  ['db', 'push', '--schema=src/prisma/schema.prisma', '--skip-generate'],
  { cwd: process.cwd(), env: process.env, stdio: 'pipe' }
);

const { WebSocket } = await import('ws');
const { prisma } = await import('../src/plugins/database.plugin.ts');
const { SignalServer } = await import('../src/gateway/signal-server.ts');

async function createTestClient() {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const user = await prisma.user.create({
    data: { email: `signal-${stamp}@example.com`, username: `signal-${stamp}`, passwordHash: 'x' },
  });
  const client = await prisma.client.create({
    data: { clientKey: `ck-${stamp}`, userId: user.userId, name: 'Test NAS' },
  });
  return { user, client };
}

function makeFastify(userId: string) {
  return {
    log: { info() {}, warn() {}, error() {} },
    jwt: {
      verify: (token: string) => ({
        userId: token === 'good-token' ? userId : '',
      }),
    },
  } as any;
}

async function startSignal(userId: string) {
  const fastify = makeFastify(userId);
  const httpServer = createServer();
  const signal = new SignalServer(fastify);
  await signal.start(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as any).port;
  return { httpServer, port };
}

function connectUrl(port: number, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  return `ws://127.0.0.1:${port}/ws/signal?${query}`;
}

async function openWs(url: string) {
  const ws = new WebSocket(url);
  const messages: any[] = [];
  ws.on('message', (data) => {
    try {
      messages.push(JSON.parse(data.toString()));
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, messages };
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('mobile joining before NAS is told nasOnline=false and is re-notified when NAS connects', async () => {
  const { user, client } = await createTestClient();
  const { httpServer, port } = await startSignal(user.userId);

  const mobile = await openWs(
    connectUrl(port, { deviceId: client.clientId, token: 'good-token', role: 'mobile' })
  );
  await wait(200);

  const initial = mobile.messages.filter((m) => m.type === 'signal_ready');
  assert.equal(initial.length, 1, 'mobile should receive one initial signal_ready');
  assert.equal(initial[0].data.role, 'mobile');
  assert.equal(initial[0].data.nasOnline, false, 'NAS is not online yet');
  assert.equal(initial[0].data.turnServers.length, 1, 'TURN credentials must be included');

  // NAS joins later.
  const nas = await openWs(
    connectUrl(port, { deviceId: client.clientId, clientKey: client.clientKey, role: 'nas' })
  );
  await wait(250);

  const mobileReady = mobile.messages.filter((m) => m.type === 'signal_ready');
  assert.equal(mobileReady.length, 2, 'mobile must be notified when NAS becomes available');
  assert.equal(mobileReady[1].data.nasOnline, true);

  // NAS itself gets a signal_ready too.
  const nasReady = nas.messages.filter((m) => m.type === 'signal_ready');
  assert.equal(nasReady.length, 1);
  assert.equal(nasReady[0].data.nasOnline, true);

  nas.ws.close();
  mobile.ws.close();
  await wait(150);
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

test('offer sent before NAS is online is not forwarded, and mobile is re-notified on NAS arrival', async () => {
  const { user, client } = await createTestClient();
  const { httpServer, port } = await startSignal(user.userId);

  const mobile = await openWs(
    connectUrl(port, { deviceId: client.clientId, token: 'good-token', role: 'mobile' })
  );
  await wait(150);

  // Mobile sends an offer while no NAS is connected (old buggy behavior).
  mobile.ws.send(JSON.stringify({ type: 'offer', id: 'off_1', deviceId: client.clientId, data: { sdp: 'x' } }));
  await wait(150);

  const nas = await openWs(
    connectUrl(port, { deviceId: client.clientId, clientKey: client.clientKey, role: 'nas' })
  );
  await wait(200);

  // The early offer was dropped (no target), but the mobile is now told NAS is online.
  const mobileReady = mobile.messages.filter((m) => m.type === 'signal_ready');
  assert.equal(mobileReady[mobileReady.length - 1].data.nasOnline, true);

  // After the mobile sends a fresh offer, the NAS receives it with from=mobile.
  mobile.ws.send(JSON.stringify({ type: 'offer', id: 'off_2', deviceId: client.clientId, data: { sdp: 'y' } }));
  await wait(200);
  const offers = nas.messages.filter((m) => m.type === 'offer');
  assert.equal(offers.length, 1);
  assert.equal(offers[0].id, 'off_2');
  assert.equal(offers[0].from, 'mobile');

  // NAS answer is forwarded back to mobile.
  nas.ws.send(JSON.stringify({ type: 'answer', id: 'ans_1', deviceId: client.clientId, data: { sdp: 'z' } }));
  await wait(200);
  const answers = mobile.messages.filter((m) => m.type === 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].from, 'nas');

  nas.ws.close();
  mobile.ws.close();
  await wait(150);
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

test('mobile is notified nasOnline=false when the NAS signal socket closes', async () => {
  const { user, client } = await createTestClient();
  const { httpServer, port } = await startSignal(user.userId);

  const mobile = await openWs(
    connectUrl(port, { deviceId: client.clientId, token: 'good-token', role: 'mobile' })
  );
  const nas = await openWs(
    connectUrl(port, { deviceId: client.clientId, clientKey: client.clientKey, role: 'nas' })
  );
  await wait(250);

  nas.ws.close();
  await wait(250);

  const mobileReady = mobile.messages.filter((m) => m.type === 'signal_ready');
  const last = mobileReady[mobileReady.length - 1];
  assert.equal(last.data.nasOnline, false, 'mobile must learn that NAS went offline');

  mobile.ws.close();
  await wait(150);
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

test.after(async () => {
  await prisma.$disconnect();
});
