import type {
  WebRTCSignalMessage,
  WebRTCOfferPayload,
  WebRTCAnswerPayload,
  WebRTCIcePayload,
  WebRTCDataMessage,
  WebRTCFileMeta,
  TurnServerConfig,
} from '@cloud-dock/shared';
import { buildIceServers, normalizeIceCandidate as normalizeIceCandidatePayload } from '@cloud-dock/shared';
import { SignalClient } from './signal-client';
import {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
} from 'react-native-webrtc';
import { fromByteArray, toByteArray } from 'base64-js';

// Hermes does not ship TextEncoder/TextDecoder. Stream IDs are short strings;
// implement the minimal UTF-8 codec locally instead of relying on globals.
function utf8Encode(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++] ?? 0;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      const b3 = bytes[i++] ?? 0;
      const code =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
    }
  }
  return out;
}

export interface WebRTCManagerOptions {
  serverUrl: string;
  deviceId: string;
  token: string;
  turnServers?: TurnServerConfig[];
}

export class WebRTCManager {
  private signalClient: SignalClient;
  private ready = false;
  private pc: RTCPeerConnection | null = null;
  private dataChannel: any | null = null;
  private deviceId: string;
  private options: WebRTCManagerOptions;
  private readonly chunkSize = 32 * 1024;
  private incomingFiles = new Map<string, { meta: WebRTCFileMeta; chunks: string[] }>();
  private connectTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private readonly connectTimeoutMs = 30000;
  private pendingIceCandidates: WebRTCIcePayload[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private retryAttempt = 0;
  private nasOnline = false;
  private closed = false;

  // VPN packet callbacks (legacy TUN mode — deprecated)
  onIPPacketReceived?: (packet: ArrayBuffer) => void;
  onVPNControlReceived?: (msg: any) => void;
  onConnectionStateChange?: (state: 'connected' | 'failed' | 'disconnected' | 'closed') => void;

  // Proxy stream callbacks (new mode: TCP over WebRTC)
  onProxyConnectReceived?: (msg: { streamId: string; host: string; port: number }) => void;
  onProxyConnectedReceived?: (msg: { streamId: string }) => void;
  onProxyDataReceived?: (msg: { streamId: string; data: ArrayBuffer }) => void;
  onProxyCloseReceived?: (msg: { streamId: string }) => void;
  onProxyErrorReceived?: (msg: { streamId: string; message: string }) => void;

  constructor(options: WebRTCManagerOptions) {
    this.options = options;
    this.signalClient = new SignalClient(options);
    this.deviceId = options.deviceId;
    this.signalClient.onMessage((msg) => this.handleSignal(msg));
  }

  start(): void {
    this.closed = false;
    this.signalClient.connect();
    // Do not start the connect timer here: the offer is only sent after the
    // server reports nasOnline, which may take a while if the NAS is offline.
    console.info('[webrtc] manager started (mobile)');
  }

  isReady(): boolean {
    return this.ready;
  }

  async sendLargePayload(_data: ArrayBuffer): Promise<boolean> {
    if (!this.ready || !this.dataChannel) return false;
    try {
      this.dataChannel.send(_data);
      return true;
    } catch (err) {
      console.warn('[webrtc] dataChannel send failed', err);
      return false;
    }
  }

  async sendIPPacket(_data: ArrayBuffer): Promise<boolean> {
    if (!this.ready || !this.dataChannel) return false;
    try {
      const msg: any = {
        type: 'ip_packet',
        data: fromByteArray(new Uint8Array(_data)),
      };
      this.dataChannel.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      console.warn('[webrtc] ip packet send failed', err);
      return false;
    }
  }

  // Proxy stream methods (new mode)
  async sendProxyConnect(streamId: string, host: string, port: number): Promise<boolean> {
    if (!this.ready || !this.dataChannel) return false;
    try {
      this.dataChannel.send(JSON.stringify({ type: 'proxy_connect', streamId, host, port }));
      return true;
    } catch (err) {
      console.warn('[webrtc] proxy connect send failed', err);
      return false;
    }
  }

  async sendProxyData(streamId: string, data: ArrayBuffer): Promise<boolean> {
    if (!this.ready || !this.dataChannel) return false;
    try {
      // Binary frame: 1 byte type (0x01) + 2 bytes streamId length (big-endian) + streamId utf-8 + payload
      const idBytes = utf8Encode(streamId);
      const frame = new Uint8Array(3 + idBytes.length + data.byteLength);
      const view = new DataView(frame.buffer);
      view.setUint8(0, 0x01);
      view.setUint16(1, idBytes.length, false); // big-endian
      frame.set(idBytes, 3);
      frame.set(new Uint8Array(data), 3 + idBytes.length);
      this.dataChannel.send(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength));
      return true;
    } catch (err) {
      console.warn('[webrtc] proxy data send failed', err);
      return false;
    }
  }

  async sendProxyClose(streamId: string): Promise<boolean> {
    if (!this.ready || !this.dataChannel) return false;
    try {
      this.dataChannel.send(JSON.stringify({ type: 'proxy_close', streamId }));
      return true;
    } catch (err) {
      console.warn('[webrtc] proxy close send failed', err);
      return false;
    }
  }

  async sendProxyError(streamId: string, message: string): Promise<boolean> {
    if (!this.ready || !this.dataChannel) return false;
    try {
      this.dataChannel.send(JSON.stringify({ type: 'proxy_error', streamId, message }));
      return true;
    } catch (err) {
      console.warn('[webrtc] proxy error send failed', err);
      return false;
    }
  }

  async sendFile(_data: ArrayBuffer, _meta: Omit<WebRTCFileMeta, 'size' | 'chunkSize' | 'chunkCount'>): Promise<boolean> {
    if (!this.ready || !this.dataChannel) return false;
    const bytes = new Uint8Array(_data);
    const size = bytes.length;
    const chunkSize = this.chunkSize;
    const chunkCount = Math.ceil(size / chunkSize);
    const fullMeta: WebRTCFileMeta = { ..._meta, size, chunkSize, chunkCount };
    try {
      for (let i = 0; i < chunkCount; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize, size);
        const chunk = bytes.subarray(start, end);
        const msg: WebRTCDataMessage = {
          type: 'file_chunk',
          meta: fullMeta,
          index: i,
          data: fromByteArray(chunk),
        };
        this.dataChannel.send(JSON.stringify(msg));
      }
      this.dataChannel.send(JSON.stringify({ type: 'file_complete', meta: fullMeta } as WebRTCDataMessage));
      return true;
    } catch (err) {
      console.warn('[webrtc] file send failed', err);
      return false;
    }
  }

  private async handleSignal(msg: WebRTCSignalMessage): Promise<void> {
    switch (msg.type) {
      case 'offer': {
        const payload = msg.data as WebRTCOfferPayload;
        this.ensurePeerConnection();
        if (!this.pc) return;
        await this.pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: payload.sdp }));
        await this.flushPendingIceCandidates();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.signalClient.send({
          type: 'answer',
          id: `ans_${Date.now()}`,
          deviceId: this.deviceId,
          data: { sdp: answer.sdp },
        });
        console.info('[webrtc] offer received', msg.deviceId);
        break;
      }
      case 'answer': {
        const payload = msg.data as WebRTCAnswerPayload;
        this.ensurePeerConnection();
        if (!this.pc) return;
        await this.pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: payload.sdp }));
        await this.flushPendingIceCandidates();
        console.info('[webrtc] answer received', msg.deviceId);
        break;
      }
      case 'ice': {
        const payload = this.normalizeIceCandidate(msg.data as WebRTCIcePayload);
        if (!payload) return;
        // Candidates can arrive before the answer. Queue them until a remote
        // description exists instead of losing the only usable LAN candidate.
        if (!this.pc || !this.pc.remoteDescription) {
          this.pendingIceCandidates.push(payload);
          return;
        }
        await this.pc.addIceCandidate(new RTCIceCandidate(payload));
        break;
      }
      case 'bye': {
        this.ready = false;
        this.closePeerConnection();
        break;
      }
      case 'signal_ready': {
        const payload = msg.data as { turnServers?: TurnServerConfig[]; nasOnline?: boolean };
        this.options.turnServers = payload?.turnServers || [];
        this.nasOnline = payload?.nasOnline !== false;
        if (!this.nasOnline) {
          this.ready = false;
          this.closePeerConnection();
          console.info('[webrtc] waiting for NAS signal connection');
          return;
        }
        // The server sends signal_ready both when the mobile joins and when a
        // previously offline NAS becomes available. If a healthy connection
        // already exists, keep it instead of renegotiating.
        if (
          this.ready &&
          this.pc &&
          this.pc.connectionState === 'connected' &&
          this.dataChannel?.readyState === 'open'
        ) {
          return;
        }
        // Otherwise tear down whatever half-dead state exists and renegotiate
        // with the fresh TURN credentials from this signal_ready.
        if (this.pc) {
          this.closePeerConnection();
        }
        this.retryAttempt = 0;
        await this.startAsCaller();
        break;
      }
      default:
        break;
    }
  }

  private normalizeIceCandidate(payload: WebRTCIcePayload | undefined): WebRTCIcePayload | undefined {
    return normalizeIceCandidatePayload(payload);
  }

  private async flushPendingIceCandidates(): Promise<void> {
    if (!this.pc?.remoteDescription || this.pendingIceCandidates.length === 0) return;
    const pending = this.pendingIceCandidates;
    this.pendingIceCandidates = [];
    for (const candidate of pending) {
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
  }

  private ensurePeerConnection(): void {
    if (this.pc) return;
    const iceServers = buildIceServers(this.options.turnServers);
    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;
    (pc as any).addEventListener('icecandidate', (event: any) => {
      // Ignore stale events from a PeerConnection that was already replaced.
      if (this.pc !== pc) return;
      if (event.candidate) {
        this.signalClient.send({
          type: 'ice',
          id: `ice_${Date.now()}`,
          deviceId: this.deviceId,
          data: {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid ?? undefined,
            sdpMLineIndex: event.candidate.sdpMLineIndex ?? undefined,
          },
        });
      }
    });
    (pc as any).addEventListener('connectionstatechange', () => {
      if (this.pc !== pc) return;
      const state = this.pc?.connectionState;
      if (state === 'connected') {
        this.ready = this.dataChannel?.readyState === 'open';
        if (this.ready) {
          this.clearConnectTimer();
          console.info('[webrtc] connected (mobile)');
          this.onConnectionStateChange?.('connected');
        }
      } else if (state === 'failed') {
        this.ready = false;
        this.closePeerConnection();
        this.onConnectionStateChange?.('failed');
        this.scheduleRetry();
      } else if (state === 'disconnected') {
        this.ready = false;
        this.onConnectionStateChange?.('disconnected');
      } else if (state === 'closed') {
        this.ready = false;
        this.onConnectionStateChange?.('closed');
      }
    });
    const dataChannel: any = pc.createDataChannel('data');
    this.dataChannel = dataChannel;
    dataChannel.binaryType = 'arraybuffer';
    dataChannel.onopen = () => {
      if (this.pc !== pc) return;
      this.ready = true;
      this.clearConnectTimer();
      console.info('[webrtc] data channel open (mobile)');
      this.onConnectionStateChange?.('connected');
    };
    dataChannel.onclose = () => {
      if (this.pc !== pc) return;
      this.ready = false;
    };
    dataChannel.onmessage = (evt: any) => {
      // Binary frame: proxy data (avoids base64 overhead)
      if (evt.data instanceof ArrayBuffer) {
        this.handleBinaryMessage(evt.data);
        return;
      }
      const text = String(evt.data || '');
      if (!text) return;
      try {
        const msg = JSON.parse(text) as any;
        const msgType = msg?.type as string;
        if (msgType === 'file_chunk') {
          const entry = this.incomingFiles.get(msg.meta.transferId) || { meta: msg.meta, chunks: [] };
          entry.chunks[msg.index] = msg.data;
          this.incomingFiles.set(msg.meta.transferId, entry);
        } else if (msgType === 'file_complete') {
          const entry = this.incomingFiles.get(msg.meta.transferId);
          if (entry) {
            console.info('[webrtc] file received', { transferId: msg.meta.transferId });
            this.incomingFiles.delete(msg.meta.transferId);
          }
        } else if (msgType === 'ip_packet') {
          try {
            const packet = toByteArray(msg.data);
            this.onIPPacketReceived?.(packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.byteLength) as ArrayBuffer);
          } catch {
            // ignore invalid ip packet
          }
        } else if (msgType === 'vpn_control') {
          this.onVPNControlReceived?.(msg);
        } else if (msgType === 'proxy_connect') {
          this.onProxyConnectReceived?.({ streamId: msg.streamId, host: msg.host, port: msg.port });
        } else if (msgType === 'proxy_connected') {
          this.onProxyConnectedReceived?.({ streamId: msg.streamId });
        } else if (msgType === 'proxy_data') {
          try {
            const data = toByteArray(msg.data);
            this.onProxyDataReceived?.({ streamId: msg.streamId, data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer });
          } catch {
            // ignore
          }
        } else if (msgType === 'proxy_close') {
          this.onProxyCloseReceived?.({ streamId: msg.streamId });
        } else if (msgType === 'proxy_error') {
          this.onProxyErrorReceived?.({ streamId: msg.streamId, message: msg.message });
        }
      } catch {}
    };


  }

  private handleBinaryMessage(buffer: ArrayBuffer): void {
    const view = new DataView(buffer);
    const msgType = view.getUint8(0);
    if (msgType === 0x01) {
      // proxy_data
      const idLen = view.getUint16(1, false); // big-endian
      const idOffset = 3;
      const dataOffset = idOffset + idLen;
      if (buffer.byteLength < dataOffset) return;
      const idBytes = new Uint8Array(buffer, idOffset, idLen);
      const streamId = utf8Decode(idBytes);
      const data = buffer.slice(dataOffset);
      this.onProxyDataReceived?.({ streamId, data });
    }
  }

  private async startAsCaller(): Promise<void> {
    if (this.pc) return;
    this.ensurePeerConnection();
    const pc = this.pc as RTCPeerConnection | null;
    if (!pc) return;
    this.startConnectTimer();
    try {
      const offer = await (pc as any).createOffer();
      await pc.setLocalDescription(offer);
      this.signalClient.send({
        type: 'offer',
        id: `off_${Date.now()}`,
        deviceId: this.deviceId,
        data: { sdp: offer.sdp },
      });
    } catch (err) {
      console.warn('[webrtc] failed to create offer', err);
      this.closePeerConnection();
      this.onConnectionStateChange?.('failed');
      this.scheduleRetry();
    }
  }

  private startConnectTimer(): void {
    if (this.connectTimer) return;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = undefined;
      if (!this.ready) {
        console.warn('[webrtc] P2P connection timeout');
        this.closePeerConnection();
        this.onConnectionStateChange?.('failed');
        this.scheduleRetry();
      }
    }, this.connectTimeoutMs);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
    }
  }

  private scheduleRetry(): void {
    if (this.closed || !this.nasOnline) return;
    if (this.retryTimer) return;
    const delay = Math.min(2000 * Math.pow(2, this.retryAttempt), 15000);
    this.retryAttempt += 1;
    console.info('[webrtc] scheduling P2P retry', { attempt: this.retryAttempt, delayMs: delay });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.closed || !this.nasOnline || this.ready || this.pc) return;
      this.startAsCaller().catch(() => {});
    }, delay);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private closePeerConnection(): void {
    this.clearConnectTimer();
    this.clearRetryTimer();
    this.ready = false;
    this.pendingIceCandidates = [];
    try {
      this.dataChannel?.close();
    } catch {}
    this.dataChannel = null;
    try {
      this.pc?.close();
    } catch {}
    this.pc = null;
  }

  close(): void {
    this.closed = true;
    this.nasOnline = false;
    this.clearRetryTimer();
    this.closePeerConnection();
    this.signalClient.close();
  }
}
