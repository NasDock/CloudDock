import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import wrtc from '@roamhq/wrtc';
import { WebRTCManager } from '../src/webrtc/webrtc-manager.js';

const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = wrtc as any;

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('NAS WebRTCManager accepts an early ICE candidate and exchanges proxy messages over the DataChannel', async () => {
  const httpServer: Server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let nasWs: WebSocket | null = null;
  const mobileMessages: any[] = [];

  httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', 'http://localhost');
    if (url.pathname !== '/ws/signal') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
      if (url.searchParams.get('role') === 'nas') {
        nasWs = ws;
        ws.send(JSON.stringify({
          type: 'signal_ready',
          id: 'sig_1',
          deviceId: url.searchParams.get('deviceId'),
          data: { role: 'nas', nasOnline: true, turnServers: [] },
        }));
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as any).port;

  const manager = new WebRTCManager({
    serverUrl: `ws://127.0.0.1:${port}`,
    deviceId: 'device-1',
    clientKey: 'ck-1',
  });

  const receivedProxyConnects: any[] = [];
  manager.onProxyConnectReceived = (peerId, msg) => {
    receivedProxyConnects.push({ peerId, ...msg });
  };
  manager.start();

  // Wait for the NAS signaling socket to arrive at the mock server.
  for (let i = 0; i < 100 && !nasWs; i++) await wait(20);
  assert.ok(nasWs, 'NAS SignalClient must connect to /ws/signal');

  // Caller side (pretend to be the mobile).
  const mobilePc = new RTCPeerConnection({ iceServers: [] });
  const mobileCandidates: any[] = [];
  mobilePc.onicecandidate = (e: any) => {
    if (e.candidate) {
      mobileCandidates.push({
        candidate: e.candidate.candidate,
        sdpMid: e.candidate.sdpMid ?? '0',
        sdpMLineIndex: e.candidate.sdpMLineIndex ?? 0,
      });
    }
  };
  const dataChannel = mobilePc.createDataChannel('data');
  dataChannel.binaryType = 'arraybuffer';
  const mobileReceived: any[] = [];
  dataChannel.onmessage = (evt: any) => {
    if (evt.data instanceof ArrayBuffer) {
      mobileReceived.push({ binary: Buffer.from(evt.data) });
    } else {
      try {
        mobileReceived.push(JSON.parse(String(evt.data)));
      } catch {
        // ignore
      }
    }
  };

  let openTimer: ReturnType<typeof setTimeout> | undefined;
  const opened = new Promise<void>((resolve, reject) => {
    dataChannel.onopen = () => {
      if (openTimer) clearTimeout(openTimer);
      resolve();
    };
    openTimer = setTimeout(() => reject(new Error('data channel did not open')), 10000);
  });

  const offer = await mobilePc.createOffer();
  await mobilePc.setLocalDescription(offer);
  const offerSdp = mobilePc.localDescription?.sdp || offer.sdp;

  // Relay NAS messages back into the caller PC.
  nasWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ice' && msg.data?.candidate) {
        const candidate = new RTCIceCandidate({
          candidate: msg.data.candidate,
          sdpMid: msg.data.sdpMid ?? '0',
          sdpMLineIndex: msg.data.sdpMLineIndex ?? 0,
        });
        mobilePc.addIceCandidate(candidate).catch(() => {});
      } else if (msg.type === 'answer' || msg.type === 'offer') {
        mobileMessages.push(msg);
      }
    } catch {
      // ignore
    }
  });

  const sendToNas = (msg: any) => {
    nasWs!.send(JSON.stringify({ ...msg, from: 'mobile' }));
  };

  // Queue at least one candidate BEFORE the offer to exercise the early-ICE path.
  for (let i = 0; i < 100 && mobileCandidates.length === 0; i++) await wait(10);
  if (mobileCandidates.length > 0) {
    sendToNas({ type: 'ice', id: 'ice_early', deviceId: 'device-1', data: mobileCandidates[0] });
    await wait(50);
  }
  sendToNas({ type: 'offer', id: 'off_1', deviceId: 'device-1', data: { sdp: offerSdp } });

  const answerDeadline = Date.now() + 5000;
  while (Date.now() < answerDeadline) {
    const answer = mobileMessages.find((m) => m.type === 'answer');
    if (answer) {
      await mobilePc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: answer.data.sdp }));
      break;
    }
    await wait(20);
  }
  await opened;

  for (let i = 0; i < 100 && !manager.isReady(); i++) await wait(20);
  assert.equal(manager.isReady(), true, 'NAS manager must be ready after DataChannel open');

  // Send proxy_connect from the mobile side and verify NAS callback receives it.
  const streamId = 'stream_test_1';
  dataChannel.send(JSON.stringify({ type: 'proxy_connect', streamId, host: '100.64.0.1', port: 3000 }));
  for (let i = 0; i < 100 && receivedProxyConnects.length === 0; i++) await wait(10);
  assert.equal(receivedProxyConnects.length, 1);
  assert.equal(receivedProxyConnects[0].streamId, streamId);
  assert.equal(receivedProxyConnects[0].host, '100.64.0.1');
  assert.equal(receivedProxyConnects[0].port, 3000);

  // NAS confirms the target connection; verify the mobile receives proxy_connected.
  const peerId = receivedProxyConnects[0].peerId;
  const sent = await manager.sendProxyConnected(peerId, streamId);
  assert.equal(sent, true);
  for (let i = 0; i < 100 && !mobileReceived.some((m) => m?.type === 'proxy_connected'); i++) await wait(10);
  const connectedMsg = mobileReceived.find((m) => m?.type === 'proxy_connected');
  assert.deepEqual(connectedMsg, { type: 'proxy_connected', streamId });

  // NAS sends binary proxy data; the mobile must receive the framed payload.
  await manager.sendProxyData(peerId, streamId, Buffer.from('HTTP/1.1 200 OK\r\n\r\nhello'));
  for (let i = 0; i < 100 && !mobileReceived.some((m) => m.binary); i++) await wait(10);
  const binaryMsg = mobileReceived.find((m) => m.binary);
  assert.ok(binaryMsg, 'mobile must receive binary proxy frame');
  const frame: Buffer = binaryMsg.binary;
  assert.equal(frame[0], 0x01, 'frame type byte');
  const idLen = frame.readUInt16BE(1);
  assert.equal(frame.subarray(3, 3 + idLen).toString('utf8'), streamId);
  assert.equal(frame.subarray(3 + idLen).toString('utf8'), 'HTTP/1.1 200 OK\r\n\r\nhello');

  manager.close();
  try {
    dataChannel.close();
  } catch {}
  try {
    mobilePc.close();
  } catch {}
  await wait(100);
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});
