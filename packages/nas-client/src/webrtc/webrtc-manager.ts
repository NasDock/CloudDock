import { logger } from '../utils/logger.js';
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
import { SignalClient } from './signal-client.js';
import wrtc from '@roamhq/wrtc';
const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = wrtc as any;

export interface WebRTCManagerOptions {
  serverUrl: string;
  deviceId: string;
  clientKey: string;
  turnServers?: TurnServerConfig[];
  localSubnets?: string[];
}

interface PeerState {
  pc: any;
  dataChannel: any | null;
  ready: boolean;
  remoteDescSet: boolean;
  pendingIceCandidates: WebRTCIcePayload[];
}

export class WebRTCManager {
  private signalClient: SignalClient;
  private peers = new Map<string, PeerState>();
  private pendingIceByPeer = new Map<string, WebRTCIcePayload[]>();
  private deviceId: string;
  private options: WebRTCManagerOptions;
  private readonly chunkSize = 32 * 1024;

  // VPN packet callbacks (legacy TUN mode — deprecated)
  onIPPacketReceived?: (packet: Buffer) => void;
  onVPNControlReceived?: (msg: any) => void;

  // Called when the DataChannel / PeerConnection for a peer is gone.
  onPeerDisconnected?: (peerId: string) => void;

  // Proxy stream callbacks (new mode: TCP over WebRTC)
  onProxyConnectReceived?: (peerId: string, msg: { streamId: string; host: string; port: number }) => void;
  onProxyDataReceived?: (peerId: string, msg: { streamId: string; data: Buffer }) => void;
  onProxyCloseReceived?: (peerId: string, msg: { streamId: string }) => void;
  onProxyErrorReceived?: (peerId: string, msg: { streamId: string; message: string }) => void;

  constructor(options: WebRTCManagerOptions) {
    this.options = options;
    this.signalClient = new SignalClient(options);
    this.deviceId = options.deviceId;
    this.signalClient.onMessage((msg) => this.handleSignal(msg));
  }

  async start(): Promise<void> {
    this.signalClient.connect();
    logger.info('WebRTC manager started (NAS)', { mode: 'lazy' });
  }

  isReady(): boolean {
    for (const peer of this.peers.values()) {
      if (peer.ready) return true;
    }
    return false;
  }

  getReadyPeerCount(): number {
    let count = 0;
    for (const peer of this.peers.values()) {
      if (peer.ready) count++;
    }
    return count;
  }

  // Placeholder for large data transfer. Returns false to indicate fallback.
  async sendLargePayload(_data: Buffer): Promise<boolean> {
    let sent = false;
    for (const peer of this.peers.values()) {
      if (!peer.ready || !peer.dataChannel) continue;
      try {
        peer.dataChannel.send(_data);
        sent = true;
      } catch (err) {
        logger.warn('WebRTC dataChannel send failed', { err });
      }
    }
    return sent;
  }

  async sendIPPacket(data: Buffer): Promise<boolean> {
    let sent = false;
    for (const peer of this.peers.values()) {
      if (!peer.ready || !peer.dataChannel) continue;
      try {
        const msg: any = {
          type: 'ip_packet',
          data: data.toString('base64'),
        };
        peer.dataChannel.send(JSON.stringify(msg));
        sent = true;
      } catch (err) {
        logger.warn('WebRTC ip packet send failed', { err });
      }
    }
    return sent;
  }

  // Proxy stream methods (new mode)
  async sendProxyConnect(peerId: string, streamId: string, host: string, port: number): Promise<boolean> {
    const peer = this.peers.get(peerId);
    if (!peer?.ready || !peer.dataChannel) return false;
    try {
      peer.dataChannel.send(JSON.stringify({ type: 'proxy_connect', streamId, host, port }));
      return true;
    } catch (err) {
      logger.warn('WebRTC proxy connect send failed', { peerId, streamId, err });
      return false;
    }
  }

  async sendProxyConnected(peerId: string, streamId: string): Promise<boolean> {
    const peer = this.peers.get(peerId);
    if (!peer?.ready || !peer.dataChannel) return false;
    try {
      peer.dataChannel.send(JSON.stringify({ type: 'proxy_connected', streamId }));
      return true;
    } catch (err) {
      logger.warn('WebRTC proxy connected send failed', { peerId, streamId, err });
      return false;
    }
  }

  async sendProxyData(peerId: string, streamId: string, data: Buffer): Promise<boolean> {
    const peer = this.peers.get(peerId);
    if (!peer?.ready || !peer.dataChannel) return false;
    try {
      // Binary frame: 1 byte type (0x01) + 2 bytes streamId length (big-endian) + streamId utf-8 + payload
      const idBytes = Buffer.from(streamId, 'utf-8');
      const frame = Buffer.allocUnsafe(3 + idBytes.length + data.length);
      frame.writeUInt8(0x01, 0);
      frame.writeUInt16BE(idBytes.length, 1);
      idBytes.copy(frame, 3);
      data.copy(frame, 3 + idBytes.length);
      peer.dataChannel.send(frame);
      return true;
    } catch (err) {
      logger.warn('WebRTC proxy data send failed', { peerId, streamId, err });
      return false;
    }
  }

  async sendProxyClose(peerId: string, streamId: string): Promise<boolean> {
    const peer = this.peers.get(peerId);
    if (!peer?.ready || !peer.dataChannel) return false;
    try {
      peer.dataChannel.send(JSON.stringify({ type: 'proxy_close', streamId }));
      return true;
    } catch (err) {
      logger.warn('WebRTC proxy close send failed', { peerId, streamId, err });
      return false;
    }
  }

  async sendProxyError(peerId: string, streamId: string, message: string): Promise<boolean> {
    const peer = this.peers.get(peerId);
    if (!peer?.ready || !peer.dataChannel) return false;
    try {
      peer.dataChannel.send(JSON.stringify({ type: 'proxy_error', streamId, message }));
      return true;
    } catch (err) {
      logger.warn('WebRTC proxy error send failed', { peerId, streamId, err });
      return false;
    }
  }

  async sendFile(buffer: Buffer, meta: Omit<WebRTCFileMeta, 'size' | 'chunkSize' | 'chunkCount'>): Promise<boolean> {
    let sent = false;
    const size = buffer.length;
    const chunkSize = this.chunkSize;
    const chunkCount = Math.ceil(size / chunkSize);
    const fullMeta: WebRTCFileMeta = { ...meta, size, chunkSize, chunkCount };

    for (const peer of this.peers.values()) {
      if (!peer.ready || !peer.dataChannel) continue;
      try {
        for (let i = 0; i < chunkCount; i++) {
          const start = i * chunkSize;
          const end = Math.min(start + chunkSize, size);
          const chunk = buffer.subarray(start, end);
          const msg: WebRTCDataMessage = {
            type: 'file_chunk',
            meta: fullMeta,
            index: i,
            data: chunk.toString('base64'),
          };
          peer.dataChannel.send(JSON.stringify(msg));
        }
        peer.dataChannel.send(JSON.stringify({ type: 'file_complete', meta: fullMeta } as WebRTCDataMessage));
        sent = true;
      } catch (err) {
        logger.warn('WebRTC file send failed', { err });
      }
    }
    return sent;
  }

  private async handleSignal(msg: WebRTCSignalMessage): Promise<void> {
    const peerId = (msg as any).from || 'unknown';

    try {
      switch (msg.type) {
      case 'signal_ready': {
        const payload = msg.data as { turnServers?: TurnServerConfig[] };
        if (payload?.turnServers && payload.turnServers.length > 0) {
          this.options.turnServers = payload.turnServers;
          logger.info('Signal ready: configured TURN servers', { count: payload.turnServers.length });
        }
        break;
      }
      case 'offer': {
        const payload = msg.data as WebRTCOfferPayload;
        // Mobile is the only caller. A new offer means a new negotiation
        // session (e.g. after the mobile reconnected), so discard any stale
        // peer connection instead of reusing a half-dead DataChannel.
        // Preserve ICE candidates that arrived right before this offer: they
        // belong to the new session and must not be dropped by the cleanup.
        const earlyIce = this.pendingIceByPeer.get(peerId);
        if (this.peers.has(peerId)) {
          this.closePeerConnection(peerId);
        }
        if (earlyIce && earlyIce.length > 0) {
          this.pendingIceByPeer.set(peerId, earlyIce);
        }
        const peer = await this.ensurePeerConnection(peerId);
        if (!peer) return;
        // A renegotiation offer on an existing peer: reset remote description
        // state so ICE candidates sent for the new offer are flushed correctly.
        await peer.pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: payload.sdp }));
        peer.remoteDescSet = true;
        await this.flushPendingIceCandidates(peer, peerId);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        this.signalClient.send({
          type: 'answer',
          id: `ans_${Date.now()}`,
          deviceId: msg.deviceId,
          data: { sdp: answer.sdp },
        });
        logger.info('Received WebRTC offer', { deviceId: msg.deviceId, peerId });
        break;
      }
      case 'answer': {
        const payload = msg.data as WebRTCAnswerPayload;
        const peer = this.peers.get(peerId);
        if (!peer) return;
        await peer.pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: payload.sdp }));
        peer.remoteDescSet = true;
        await this.flushPendingIceCandidates(peer, peerId);
        logger.info('Received WebRTC answer', { deviceId: msg.deviceId, peerId });
        break;
      }
      case 'ice': {
        const payload = msg.data as WebRTCIcePayload;
        const peer = this.peers.get(peerId);
        if (!peer) {
          // ICE arrived before the offer created the peer state. Keep it in a
          // small per-peer queue keyed by peerId and replay once the peer exists.
          const normalized = this.normalizeIceCandidate(payload);
          if (!normalized) return;
          const queued = this.pendingIceByPeer.get(peerId) || [];
          queued.push(normalized);
          this.pendingIceByPeer.set(peerId, queued);
          return;
        }
        if (!peer.remoteDescSet) {
          const normalized = this.normalizeIceCandidate(payload);
          if (!normalized) return;
          peer.pendingIceCandidates.push(normalized);
          return;
        }
        await this.addIceCandidate(peer, payload, peerId);
        break;
      }
      case 'bye': {
        this.closePeerConnection(peerId);
        logger.info('WebRTC session closed', { deviceId: msg.deviceId, peerId });
        break;
      }
      default:
        break;
      }
    } catch (err: any) {
      logger.warn('Failed to handle WebRTC signal', {
        peerId,
        type: msg.type,
        error: err?.message || String(err),
      });
    }
  }

  private async addIceCandidate(peer: PeerState, payload: WebRTCIcePayload, peerId: string): Promise<void> {
    const candidate = this.normalizeIceCandidate(payload);
    if (!candidate) return;

    try {
      await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err: any) {
      logger.warn('Ignoring invalid WebRTC ICE candidate', {
        peerId,
        error: err?.message || String(err),
      });
    }
  }

  private normalizeIceCandidate(payload: WebRTCIcePayload | undefined): WebRTCIcePayload | undefined {
    return normalizeIceCandidatePayload(payload);
  }

  private async flushPendingIceCandidates(peer: PeerState, peerId: string): Promise<void> {
    const fromPeer = this.pendingIceByPeer.get(peerId);
    if (fromPeer && fromPeer.length > 0) {
      this.pendingIceByPeer.delete(peerId);
      peer.pendingIceCandidates.unshift(...fromPeer);
    }
    if (!peer.remoteDescSet || peer.pendingIceCandidates.length === 0) return;
    const pending = peer.pendingIceCandidates;
    peer.pendingIceCandidates = [];
    for (const payload of pending) {
      await this.addIceCandidate(peer, payload, peerId);
    }
  }

  private async ensurePeerConnection(peerId: string): Promise<PeerState | undefined> {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const iceServers = buildIceServers(this.options.turnServers);
    const pc = new RTCPeerConnection({ iceServers });

    const peer: PeerState = {
      pc,
      dataChannel: null,
      ready: false,
      remoteDescSet: false,
      pendingIceCandidates: [],
    };
    this.peers.set(peerId, peer);

    pc.onicecandidate = (event: any) => {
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
    };

    pc.onconnectionstatechange = () => {
      // Stale events from a replaced PeerConnection must not touch the new peer.
      if (this.peers.get(peerId) !== peer) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        peer.ready = true;
        logger.info('WebRTC connected (NAS)', { peerId });
      } else if (state === 'failed' || state === 'disconnected' || state === 'closed') {
        peer.ready = false;
        if (state === 'failed' || state === 'closed') {
          this.peers.delete(peerId);
          this.pendingIceByPeer.delete(peerId);
          this.onPeerDisconnected?.(peerId);
        }
      }
    };

    pc.ondatachannel = (event: any) => {
      if (this.peers.get(peerId) !== peer) return;
      peer.dataChannel = event.channel;
      peer.dataChannel.onopen = () => {
        if (this.peers.get(peerId) !== peer) return;
        peer.ready = true;
        logger.info('WebRTC data channel open (NAS)', { peerId });

        // Notify mobile of the local subnet so it can route LAN traffic
        const localSubnets = this.options.localSubnets || [];
        if (localSubnets.length > 0 && peer.dataChannel?.readyState === 'open') {
          try {
            peer.dataChannel.send(JSON.stringify({
              type: 'vpn_control',
              action: 'route_update',
              payload: { routes: localSubnets },
            }));
            logger.info('Sent local subnets to mobile', { peerId, localSubnets });
          } catch (err: any) {
            logger.warn('Failed to send local subnets to mobile', { peerId, error: err.message });
          }
        }
      };
      peer.dataChannel.onclose = () => {
        if (this.peers.get(peerId) !== peer) return;
        peer.ready = false;
        this.pendingIceByPeer.delete(peerId);
        this.onPeerDisconnected?.(peerId);
      };
      peer.dataChannel.onmessage = (evt: any) => {
        // Binary frame: proxy data (avoids base64 overhead)
        if (evt.data instanceof ArrayBuffer) {
          this.handleBinaryMessage(peerId, evt.data);
          return;
        }
        const data = String(evt.data || '');
        if (!data) return;
        try {
          const msg = JSON.parse(data) as any;
          const msgType = msg?.type as string;
          if (msgType === 'file_complete') {
            logger.info('WebRTC file received (NAS)', { transferId: msg.meta?.transferId });
          } else if (msgType === 'ip_packet' && msg.data) {
            try {
              const packet = Buffer.from(msg.data, 'base64');
              this.onIPPacketReceived?.(packet);
            } catch {
              // ignore invalid ip packet
            }
          } else if (msgType === 'vpn_control') {
            this.onVPNControlReceived?.(msg);
          } else if (msgType === 'proxy_connect') {
            this.onProxyConnectReceived?.(peerId, { streamId: msg.streamId, host: msg.host, port: msg.port });
          } else if (msgType === 'proxy_data' && msg.data) {
            try {
              const buf = Buffer.from(msg.data, 'base64');
              this.onProxyDataReceived?.(peerId, { streamId: msg.streamId, data: buf });
            } catch {
              // ignore invalid proxy data
            }
          } else if (msgType === 'proxy_close') {
            this.onProxyCloseReceived?.(peerId, { streamId: msg.streamId });
          } else if (msgType === 'proxy_error') {
            this.onProxyErrorReceived?.(peerId, { streamId: msg.streamId, message: msg.message });
          }
        } catch {
          // ignore
        }
      };
    };

    return peer;
  }

  private handleBinaryMessage(peerId: string, buffer: ArrayBuffer): void {
    const view = new DataView(buffer);
    const msgType = view.getUint8(0);
    if (msgType === 0x01) {
      // proxy_data
      const idLen = view.getUint16(1, false); // big-endian
      const idOffset = 3;
      const dataOffset = idOffset + idLen;
      if (buffer.byteLength < dataOffset) return;
      const idBytes = new Uint8Array(buffer, idOffset, idLen);
      const streamId = new TextDecoder().decode(idBytes);
      const data = Buffer.from(buffer.slice(dataOffset));
      this.onProxyDataReceived?.(peerId, { streamId, data });
    }
  }

  private closePeerConnection(peerId?: string): void {
    if (peerId) {
      const peer = this.peers.get(peerId);
      if (peer) {
        try {
          peer.dataChannel?.close();
        } catch {}
        try {
          peer.pc?.close();
        } catch {}
        this.peers.delete(peerId);
      }
    } else {
      for (const [id, peer] of this.peers) {
        try {
          peer.dataChannel?.close();
        } catch {}
        try {
          peer.pc?.close();
        } catch {}
      }
      this.peers.clear();
    }
    if (!peerId) {
      this.pendingIceByPeer.clear();
    } else {
      this.pendingIceByPeer.delete(peerId);
    }
  }

  close(): void {
    this.closePeerConnection();
    this.signalClient.close();
  }
}
